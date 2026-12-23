<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Landing failures and overlapping branches" (b044db34-48e8-4060-85e3-ff0a4ea5381c); change it there. -->

# Landing failures and overlapping branches

## A landing's first failure

AFK-2483: once a gating check fails off the network (`failsOnCode`, which the verdict reads too), `inLanes` stops the rest: a Mac job is stopped, and the hub stops waiting and sends the cell `check-stop` (afk-cell 0.1.91 on). From the `hub` delivery that carried AFK-14879's change at 13:07 UTC on 23 Dec 2026, the cell's agent keeps that stop until the check's run ends, so a check whose task reaches it after the stop, or while its pod is being readied or made, makes no pod (answering that the hub stopped it before its pod was made) or loses it at once; the stop lives in the agent's memory alone, so an agent that restarts between the stop and the task still makes the pod. From the same delivery a word the cell sends of a stopped check's pod once its run has ended counts no wait for room (`podRoomOf` in `check-place/cell.ts`). A lane's next never begins, and a check still waiting on its needs (AFK-4127) ends there too, unless a need it waited on didn't pass, when it ends `skipped` naming that need. Each is recorded `stopped` (pg migration 135), its output so far and why; like `skipped`, it is no pass, no failure and no run's time. A network failure, or a scheduled run, stops nothing.

## A check that failed on the network

The connects out of a cell stall now and then, as those out of Colima's VM on the M5 did, so the lander tells a network failure from a red (AFK-911, `networkFailure` and `onceMoreOnNetwork` in `src/lib/check-place/shared.ts`):
- **A step failed on the network** when it exits **75** (BSD's `EX_TEMPFAIL`, "try again later"), the contract any product's setup can use, or when its output shows a DNS or connect error as npm, corepack, curl, busybox wget, apk, Go's dialer or pip print it, or a Go HTTP request to an `https` URL that timed out, as Terraform's registry client prints it (AFK-2828), or a 5xx, 408 or 429 answer from a named host in go-getter's words (`github.com: bad response code: 504`, Terraform's download of a provider's zip) or in Terraform's registry client's (`504 Gateway Timeout returned from github.com`, AFK-6219); any other 4xx, a missing provider and a checksum mismatch stay the change's. An error a tool wrapped over up to four lines, as Terraform wraps its diagnostics, is read joined. A refused or reset connection doesn't count, since a suite meets those from its own services when the code is wrong. Nor does a suite's own `context deadline exceeded`, with no request to an `https` URL beside it.
- **A setup that failed on the network is run once more,** 30 s later (`AFK_LANDER_NETWORK_RETRY_MS`), in a pod made again. Its check run keeps both outputs, with a line between them saying it ran again.
- **A check is never run again,** but one that failed on the network is labelled.
- **Where every failed step failed on the network,** the landing is `failed` with `infrastructure: network`, `networkErrors` (each step and the line that said so), and an error that says to call `land` again with the same branch, not to fix anything. The lander runs such a landing again itself before it ends it that way (the next section).

A landing where any step failed otherwise reads as an ordinary red.

## A failure on the lander's own side waits, rather than going back to its Do

AFK-4822: a landing that fails through no fault of its change is queued again, by one hold per repo or a re-run of that landing alone, within a 2 h bound. Moved to its own part, [A failure on the lander's own side waits, rather than going back to its Do](../a-failure-on-the-landers-own-side-waits-rather-than-going-back-to-its-do.md), as this document outgrew a single read.

## Overlap

Branches in flight that change any of the same files are named twice:
- at push time, by afk's remote's `post-receive` hook, as `remote: afk: overlap: …` lines;
- in `land`'s result, as `overlaps` where the changes meet and `shares` where they don't (AFK-2565, [Whether two branches' changes meet](../whether-two-branches-changes-meet.md).

In `land`'s result each overlap carries `session`: the live Do or Chat on its todo, by the name `SendMessage` takes, or null where nobody is live on that branch to message (AFK-1405). Before it said so, most overlaps that went unannounced were branches whose Do had parked, rested or ended, which sessions had to find out for themselves (`overlapsToTell` in `src/lib/lander.ts`, from the session manager's live peers). A live one also carries `messaged`: whether the caller has sent a `SendMessage` naming that todo's ref, read from its own transcript in the store (`peersMessaged`), and `next` names each that hasn't heard from it (`unmessagedLine`, AFK-1696). Five of nine misses after AFK-1405 confirmed a re-land, after a conflict or a failed check, without messaging a peer that call named. A Do that messaged with a `uds:` address, not by name, reads as unmessaged, so `next` only advises and never refuses.

So of two overlapping branches, the second is warned as it pushes, and the first as it lands, before either is on main. A branch that main already carries changes nothing, so it drops out by itself. Two more are left out, since neither is in flight (AFK-935):
- **A file whose copy on the other branch is main's already**, such as a pre-rebase copy of a commit that landed. It still differs from its own merge-base, so only `git diff main <branch>` tells.
- **Every branch of a closed todo.** Its namespace waits out the sweep's grace (below) for a revived Do. `land` asks the store which todos are closed; for the hook, the route passes their prefixes as `AFK_CLOSED_PREFIXES` on the push request (`closedNamespaces` in `src/lib/git-remote.ts`).
