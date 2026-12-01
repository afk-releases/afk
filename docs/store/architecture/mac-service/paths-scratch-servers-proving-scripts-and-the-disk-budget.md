<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Paths, scratch servers, proving scripts and the disk budget" (4227d5fb-381e-4ade-a6b6-a5f34dcc7f58); change it there. -->

# Paths, scratch servers, proving scripts and the disk budget

## Where things are on a Mac

| | |
|---|---|
| `$AFK_HOME/mac-agent/agent.mts` | the agent |
| `$AFK_HOME/logs/mac-agent.log`, `.err.log` | its output |
| `$AFK_HOME/mac/git/` | the fetch cache |
| `$AFK_HOME/mac/slots/build-<n>/` | each build slot's checkouts and DerivedData, 8 GB per slot (*The disk budget*) |
| `$AFK_HOME/mac/builds/<job>/` | finished builds' apps |
| `$AFK_HOME/mac/results/<job>.xcresult` | tests' result bundles, two days |
| `$AFK_HOME/mac/results/<job>.report` | a journey run's report (AFK-1858), two days |
| `$AFK_HOME/mac/journeys/<job>/` | a journey run's device set on a Mac whose agent runs jobs as itself (a board's own, or the VM of a Do's own environment, AFK-9550), and its companion's and Appium's logs, two days |
| `$AFK_HOME/mac/results/<job>.composed/` | a journey recording as its job composed it (AFK-3651): `clip.mp4` and `result.json` only, two days. What the run left (`<set>-record`) is composed in its place and removed there |
| `$AFK_HOME/tools/ffmpeg-9.0.2/`, `$AFK_HOME/tools/sharp-0.35.5/` | the pinned ffmpeg and sharp a recording is composed with, on a Mac whose agent runs jobs as itself (a board's own, or the VM of a Do's own environment, AFK-9550) (on a dedicated host, `/opt/afk/ffmpeg-9.0.2/` and `/opt/afk/sharp-0.35.5/`, root's, from setup-mac-host.sh) |
| `$AFK_HOME/mac/journeys/<job>-kit/` | a recording's copy of afk's kit, on a Mac whose agent runs jobs as itself (a board's own, or the VM of a Do's own environment, AFK-9550) (a build user's is `sims-kit` in its slot) |
| `/tmp/afkj-<job>.sock` | a journey run's idb companion, while it runs; a recording's tap proxy, with the companion inside `/tmp/afkj-<job>.sock.d/` (mode 700) |
| `$AFK_HOME/mac/logs/appium-<udid>.log` | a lease's Appium's output |
| `$AFK_HOME/mac/recordings/` | a lease's recording while it records, and kept up to 30 minutes for afk to fetch again where afk lost it (AFK-928); removed once sent |
| `$AFK_HOME/tools/appium-2.13.1/` | the pinned Appium, its XCUITest driver and `wda-<version>/` (on a dedicated host, a lease user's Appium is `/opt/afk/appium-2.13.1/` instead) |
| `$AFK_HOME/mac/logs/<job>.log` | each job's whole log |
| `$AFK_HOME/mac/sims/` | a remote Mac's lease sets |
| `$AFK_HOME/mac/print/` | a print's file, while `lp` takes it |
| `$TMPDIR/afk-companions-<hash>/<job>.sock` | each lease's companion, in a mode-700 directory per `AFK_HOME` |
| `$AFK_HOME/tools/idb-companion-1.6.6/` | the pinned companion (setup-mac.sh, or the agent on first use) |
| `$AFK_HOME/mac/signing/<job>/` | a signing job's keychain and files, only while it runs (AFK-645) |
| `$AFK_HOME/tools/pymobiledevice3-11.29.0/` | the pinned pymobiledevice3, a venv, for a till's screenshot |

## Running one against a scratch server

*Before pods.* A Do changing the agent proves it with `own_environment`'s `mac: true`, which runs its branch's agent in a VM on a VM host, joined to its own environment alone: [Developing the Mac service](../developing-the-mac-service.md) (AFK-1683). What follows is a scratch agent run as the user against a server of your own (`serve.sh`).

An agent need not be a LaunchAgent. Mint a code from your server (`POST /api/macs/join-codes`), trade it (`POST /api/macs/agent/join`) and keep the token in a mode-600 file. Then run

```
AFK_HOME=<scratch> AFK_COORDINATOR_URL=http://127.0.0.1:<port> AFK_MAC_TOKEN_FILE=<file> node mac-agent/agent.mts
```

Pipe the token straight into a mode-600 file. Where the classifier blocks the join-code `curl` as Credential Exploration (AFK-627's Do, 11 Oct 2026), put the exact commands to the user as a `for_user` card and run them on their yes. To lease, start a scripted Do on your server (`POST /api/todos/<id>/sessions`). A scratch `AFK_HOME` needs `tools/idb-companion-1.6.6`, which can be symlinked from `~/.afk/tools`. `AFK_MAC_SIM_SLOTS=1` makes the queue easy to see. A session-less probe can use the jobs API: give a `sessions` row a `runner_token_hash` and send the token as the bearer.

**Run it from a copy, never from your clone's `mac-agent/agent.mts`.** An agent whose version differs from the one its server serves writes the served source over its own file and exits (`updated to <version>; exiting for launchd to start it`). The server serves the copy in its build snapshot, so an edit made to your clone after the server started is overwritten silently. AFK-1858's Do lost a fix to it on 29 Oct 2026, and committed the reverted file. Copy the file to a directory of its own, `cp mac-agent/agent.mts <scratch>/agent-copy/`, and run `node agent.mts` there. A change to the agent reaches it only once the server is restarted on the change.

Two things to know. Every agent you start polls until you kill it by its pid (`pgrep -f` on a relative path misses it), and two agents for one Mac split its work between them. And while a session's process is not live, the local set sweep shuts down its devices, unless a lease is up in the store.

## Proving a product's scripts through the service

A product whose scripts call the service (such as one client product's `tools/dev`) proves them with a Do that has no Xcode. Run that Do on a server of your own (`serve.sh` in a clone). A Do on a client's product did it this way on 10 Oct 2026:
1. **Join a Mac.** Join a scratch agent: `POST /api/macs/join-codes` gives the code, and `POST /api/macs/agent/join` `{"code": …}` trades it for the token, kept in a mode-600 file. Then run `node mac-agent/agent.mts` as *Running one against a scratch server* says.
2. **Make the product.** `POST /api/products`, then `POST /api/products/<id>/repos` `{"name": …, "url": <a local clone>}`. Use a clone whose `main` is the commit under test, such as `git clone --no-local -b <branch> <worktree> staging && git -C staging branch -m <branch> main`.
3. **Start the Do.** `POST /api/products/<id>/todos` with a scripted body, then `POST /api/todos/<id>/sessions` `{"mode":"do"}`. Have the body put a directory of stub `xcodebuild`, `xcrun`, `simctl` and `sips` first on PATH, each failing loudly with a marker such as `NOXCODE`. A clean run then *proves* nothing in the session reached for Xcode, rather than trusting it didn't. Also have it push HEAD to its own namespace first, since the service builds only what afk's remote has.
4. **Read along.** Read the Do's CLI transcript: `~/.claude/projects/<its workspace, path-encoded>/<cliSessionId>.jsonl`, where `cliSessionId` comes from `GET /api/sessions/<id>`. End with an `ask_questions` card, so the Do stays up while you look. `POST /api/sessions/<id>/message` sends it more work; a message to a parked Do revives it.

## The disk budget

What the service keeps on a Mac's disk is bounded (AFK-872). On 12 Oct 2026 the M5's `~/.afk/mac` held 18 GB, and 21 GB by 14 Oct: 9.6 GB of build-0's DerivedData (three of its four repos last built on 10 Oct), 3.2 GB of build-1's, 2.8 GB of checkouts, and 5.4 GB in 75 kept builds of about 83 MB each.

| What | Bound |
|---|---|
| A build slot's repos, DerivedData and checkout together | **8 GB per slot** (`SLOT_MAX_BYTES`; `AFK_MAC_SLOT_GB` in the LaunchAgent overrides it). After every build or test the agent measures each repo in that slot with `du` (`holdSlot`) and, while the slot is over, removes the repo built longest ago, its DerivedData and its checkout both. The repo just built, and any built in the last hour, stay, so a repo over 8 GB on its own keeps its warmth. "Built" is the mtime the agent stamps on both directories at a job's start and end. The hold is registered before the slot is freed, and the next build in that slot waits for it to settle (`slotHolds`, AFK-2551). Its deletes, and every other delete of a build tree (the checkout, kept builds, results and logs), are a child `rm -rf` (`removeTree`), never a recursive delete on the agent's thread. On the M5 (two slots) that is at most 16 GB |
| A build's app, a test's result bundle and the job's log | **while a session can still name them**, and never past two days. At every hello (every ten minutes) the agent reports the jobs it holds files for (`kept`), and afk answers `unnamed`: those of them it has a row for on that Mac which have ended and whose session is gone, attached to nothing (a delivery's archive, a scheduled check), or on a todo that has closed. Only that session's `install_app` and file fetch can name a build, so nothing can reach them after. The agent removes each, never one it is running. The two-day age rule stays behind it, for a job afk has pruned |
| The git fetch cache, `mac/git/` | unbounded: 44 MB on 14 Oct |
| Recordings | 4 GB ([*Simulator leases*](simulator-leases.md), AFK-928) |

- **afk names only its own jobs.** The answer is one read over the ids the agent sent (`macJobsUnnamed`), and an id with no row on that Mac is never named. So a scratch agent sharing `~/.afk/mac` with the real board's, answered by a server that knows none of its jobs, removes nothing of the real board's (the AFK-843 shape, judged against a store that knew none of the files). Slots, though, are shared by folder, as they always were: two agents on one `AFK_HOME` build in the same `build-0`. Give a scratch agent its own `AFK_HOME`.
- **An agent from before AFK-872** sends no `kept` and reads no `unnamed`, so its Mac keeps the two-day rule until it updates itself.

## Limits

- A build's app and a test's result bundle stay on the Mac that made them while their session can name them, and never more than two days: fetching or installing one needs that Mac online.
