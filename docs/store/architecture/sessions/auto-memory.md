<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Auto memory" (4e177229-df22-407d-9d12-eb6a040570df); change it there. -->

# Auto memory

Claude Code's auto memory is on in every session afk starts but a Verify, a click op's driver (AFK-10220) and, from the `hub` delivery that carried AFK-10942's change at 09:06 UTC on 1 Dec 2026, afk's go-ahead check, whose job profiles are marked `keepsNoMemory`, because sessions run on the CLI's `claude_code` preset (`spawn` in `session-runner.ts`) and afk names a memory folder for each one. This document covers whose memory a session gets, where it is kept, and how it moves in a cell and on the dev server. It was built by AFK-657.

## Whose memory a session gets

`memoryOwnerOf` (`src/lib/memory.ts`) picks one owner per session:
- **A product.** Every session at product or todo altitude uses its product's memory: Dos, explorations and every manager role.
- **A client.** Client-altitude sessions use their client's memory.
- **None.** Platform sessions with neither, such as the model probe and the classifiers, get the SDK's default.

**A Verify keeps no memory** (AFK-8820). Its job profile is marked `keepsNoMemory` (`job-profiles.ts`), so `SessionRunner.memoryDir()` names no folder for it, and the settings it spawns with send `autoMemoryEnabled: false`, which also keeps the CLI off its default per-cwd folder. Its first call holds no `MEMORY.md` and no memory instructions, and its runner syncs nothing. A Verify's lessons go in the Verification standard and the tree documents it reads instead. The gate is the runner's, not `memoryOwnerOf`'s: `LiveSession.memoryOwner()` still names a Verify's product, since `speakerOf` reads it as a speaker's role scope. A Verify revived from a conversation begun before this keeps the prompt recorded at its start (`snapshot: true`), memory section included, but runs with no folder.

Memory has no role scope otherwise. The ops manager, a UX Do and an exploration on one product read and write the same files. Knowledge that belongs to one role lives in that role's documents instead (`documents.role_job`, such as the Ops policy, the Security standard and the Quality register).

A product moved to another client keeps its memory.

## Where it is kept

- **The store.** `memory_files` (`owner_kind` of `product` or `client`, `owner_id`, `name`, `content`, `updated_at`) is the only durable copy (`src/lib/store/memory.ts`). `memory_imports` records the one-time import of an owner's old `~/.claude/projects/…/memory` folder. On a hub, that is the hub's Postgres.
- **The folder.** This is each session's working copy, which the CLI reads and writes as `autoMemoryDirectory` (`sessionSettings` in `src/lib/guardrails/approval.ts`).
  - On the dev server it is `$AFK_HOME/memory/{products|clients}/<id>`, which all of an owner's sessions there share (on a Mac's afk, `~/.afk/memory`, until AFK-2282).
  - In a cell it is `/afk-disk/home/.afk-memory` (`pod-boot.ts`), on the session's own disk, which outlives a suspend.
- **`MEMORY.md`** is generated from each file's frontmatter as `- [name](file) — description` (`memoryIndexOf` in `memory-sync.ts`). It is never stored, and a session's own edit to it is overwritten.
  - The CLI loads only `MEMORY.md` at a session's start, and only its first 200 lines or 25 KB, cutting the rest without telling the session. So the index keeps itself under 18,000 bytes and 150 lines (`MEMORY_INDEX_BYTES`, `MEMORY_INDEX_LINES`, AFK-1968).
  - It lists feedback and user memories first, then reference memories, then the rest. Within each group the newest comes first. Each description is cut at 120 characters (`MEMORY_DESCRIPTION_CHARS`).
  - Where not every memory fits, the last line counts the older memories it leaves out, names the folder, and says to find them by name with `ls` or by content with `grep`.
  - The store hands both its whole list and a delta's names newest first (`ORDER BY updated_at DESC, name`), so the server's index and a runner's keep the same lines.
  - The files themselves are read on demand.

**Memory is for short typed facts.** A memory over 4,000 characters (`MEMORY_LONG_CHARS`) is long-form. What it knows goes where its kind belongs: rules a role works by go to that role's documents, what is true of the code goes to a tree document, unfinished intent goes to a todo, and a dated note whose todo has closed is deleted. The memory keeps a one-line pointer, or nothing. Role documents of this kind include the ops manager's *Ops lessons*, which its briefing names as read before any `file_trust`, `file_ask` or leak todo, the Security lead's *Security lead lessons*, the UX manager's *UX manager lessons* and the Delivery lead's *Delivery lead: how a wake is worked*. A role's document stays unsigned unless it is one of `SIGNED_ROLE_DOCS`, so a write to it parks no card.

## How it moves

The runner (`runner/runner.mts`) wraps the session in `withMemorySync` (`src/lib/memory-sync.ts`). That runs the same way in a cell pod and in the dev server's local runner.
- **Before the CLI starts,** a forced exchange fills the folder.
- **After each Write, Edit, MultiEdit, NotebookEdit or Bash call,** a PostToolUse hook exchanges again. It skips the exchange when nothing changed and the last pull is under a minute old (`MEMORY_PULL_MS`). Where the exchange pushed a change, and a memory it pushed is over 4,000 characters or the index left memories out, the hook's answer carries a warning to the session as `additionalContext` (`memoryWarning`, AFK-1968). It warns once per push and never refuses.
- **At each turn's end,** an exchange is forced.
- **At the end of the run,** a last forced exchange, capped at 30 s, goes before the runner sends its end (`runner-leaving.ts`, AFK-776).
- **At each prompt,** a UserPromptSubmit hook hands the session anything it has yet to be told, where no call came first.

**When exchanges fail** (AFK-3937). An exchange waits out a server that is away (a 5xx, 404 or 409) for at most 30 s (`MEMORY_EXCHANGE_MS` in `runner-start.ts`). Past that, `ServerChannel.until`'s `giveUpMs` destroys the request in flight and sends no retry (`GaveUp`), so an exchange given up on never reaches the server after one sent since. A refusal (any other 4xx), a 2xx that isn't JSON, or a folder the runner can't read fails at once. Each failure says what the runner saw: the route, the status and the first 200 characters of the reply, or the folder error's message.
- **A spell tries again by itself** (AFK-8564). 15 s after each failure (`MEMORY_RETRY_MS` in `memory-sync.ts`), the sync makes a forced exchange on an unref'd timer of its own, which holds no tool call, so a spell ends within one try of the store answering, mid-turn or idle. While a spell lasts every sync exchanges, so a hook's sync with nothing to push can't end one without reaching the store. The runner stops the tries after its last sync (`MemorySync.stop`).
- **A spell of a server that is away is told only past a bound.** `runner-start.ts` wraps the channel's `GaveUp`, and any error `away()` reads, in `StoreAway`. A spell of those is told only once it has lasted `MEMORY_TELL_AFTER_MS` (5 min) from its first failure, which covers a cell agent's upgrade gap (98 s on 19 Nov 2026, against the 10 min a hub holds runners through, `AGENT_GAP_MAX_MS`): in that gap no session in the cell can exchange either, since the agent forwards every exchange. A spell that ends inside the bound is told to nobody, its end included. A refusal, a 2xx that isn't JSON or a folder the runner can't read is told at its failure, as is the first such failure inside an away spell.
- **The session is told** once when a spell is told, in the next hook's `additionalContext`, and once when an exchange works again, with how many failed (`memoryTroubleWords`), unless the spell ended before it took the first. It is told that what it writes stays in its own folder until then, and to put what another session must know in a todo or a document.
- **The record is told** the same two moments: the runner sends a system message of afk's own subtype, `afk_memory_sync`, through its outbox (`memoryTroubleMessage`), which reaches the server by its own route. So `session_events` holds it under the session's id, and the transcript draws it as an info row.
- **A tool call waits on no exchange while a spell lasts.** The sync starts in the background, and asks made while one is queued join it, so only the call that met the failure was held by it.

What changed in the folder meanwhile goes up at the first exchange that works, since a change not yet pushed is still a change. On 30 Oct 2026 every exchange of AFK-3908's runner after 21:07:59 failed fast, told to no one but the pod's stderr, and the next ops manager started from a note three hours old.

An exchange is `POST /api/runner/<id>/memory`, under the session's runner token (`runner-routes.ts`).
- **The request** is `{ put, delete, since }`.
- **The reply** is a delta: `{ files, names, version }`.
- **`since`** is the last version seen less a 10 s overlap (`MEMORY_OVERLAP_MS`), because a write can commit behind one already seen. A delta that names a file the folder never held makes the next exchange ask for everything.
- **A cell pod** reaches the route through its cell agent's runner forwarder on `:8083`, POST only ([Cells](../cells.md)).

**Conflicts.** The last writer wins, per whole file, with no merge (`applyMemoryChanges`). Within one change set, the last put of a name wins, and a name both put and deleted is deleted. A runner measures change against what its last exchange saw. Its first exchange measures against the folder's baseline instead (AFK-1886). After every exchange the runner writes `.afk-memory-baseline.json` into the folder: a sha256 of each file as last exchanged, written to a temporary file and renamed into place, since a Mac's sessions share the folder. It is a dot-name and not markdown, so it is never synced. A fresh runner, such as a pod resumed on its own disk or a session joining a shared Mac folder, reads the baseline before it reads the folder. It pushes only the files that differ from the baseline, deletes the names the baseline holds that the folder has lost, and takes the store's copy of everything else. A folder with no baseline, or one that can't be read, is taken as unchanged since its last sync: the store wins every file it holds, and a file only the folder holds is kept and pushed at the next exchange.

**A folder lost is memory lost.** Every exchange sends a delete for each name its last exchange saw that the folder no longer holds, and a folder gone at an exchange is made again, empty (`mkdirSync` in `MemorySync.local()`). So a session that moves its folder aside or empties it deletes every memory its owner holds at its next Write, Edit or Bash call. `applyMemoryChanges` deletes those rows outright, since `memory_files` keeps no history, and the other sessions' folders drop their copies at their next exchange, so only a restore from afk-pg's backups brings them back. A probe of the sync makes one file unreadable instead (mode 000 under the session's own uid, since root reads it) and leaves the folder where it is (AFK-5556).

**A machine move** carries memory in the store. The folder is refilled at each session's next start (Moving afk to another Mac).

## On a Kiro session (AFK-8675)

A session on a Kiro account runs kiro-cli, not Claude Code, so nothing in the CLI tells it about afk's folder. The runner fills and syncs the folder as above: `withMemorySync` wraps the session, and its PostToolUse hook runs under afk's names for Kiro's tools (`kiro-tools.ts`), so `fs_write`, `fs_append` and `str_replace` sync as Write and Edit, and `run_command` as Bash (`guardrails/acp-hooks.ts`). `kiro-engine.test.ts` holds a memory written, changed and deleted by those three reaching the store.

- **What the session is told.** `kiroSteering` (`kiro-engine.ts`) adds a third `always` steering document, `afk-memory`, beside `afk-briefing` and `afk-tool-names`, wherever the session's settings name a folder. It holds afk's own words on memory (`kiroMemoryNote` in `kiro-tools.ts`, read by the prose guard), then the folder's `MEMORY.md` as it reads when the session opens, or a line saying the folder holds no memories yet. The words name the folder by the path the pod sees, and cover what the CLI's preset tells a Claude Code session: one fact per file, the frontmatter with `metadata.type`, updating the file that already covers a fact, what to leave out, that afk writes `MEMORY.md`, and reading a memory before acting on it. It goes at `session/new` and again at `session/load`, so a revived session reads the index afresh, as Claude Code does at each start. A change made during the session reaches it through the folder and the sync's notes. One of afk's own one-turn calls, and a session with no folder, get none.
- **Kiro's own memory stays off.** kiro-cli 3.2's engine has a memory of its own: a `memory` tool, an index at session start, a reflection pass, a store at `~/.kiro/memories/memories.db` and a cloud sync. It reads each session's mode from `_meta.kiro.settings.memory`, and its default is off. afk sends `{ mode: "disabled", reflection: false }` (`KIRO_MEMORY_OFF`) at every `session/new` and `session/load` rather than lean on that default. At load, the engine keeps a mode the session already stored as explicit. A permission request for the `memory` tool is refused before afk's hooks run, and the refusal tells the session that its memories go in afk's folder (`kiroMemoryRefusal`).

## What nothing does

- Nothing prunes or deduplicates memory files, and nothing refuses a long one: the hook only warns. Pruning is the writing role's job.
- No page in afk shows memory. The history role can read `memory_files`.
- afk's own briefings don't mention memory. On Claude Code the CLI's preset says how to use it, and on Kiro the `afk-memory` steering document does (above).
