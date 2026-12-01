<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0058 Macs join a service that afk coordinates, and a session leases what it needs from it" (b5bc4015-6e69-4848-a4f7-c8f386dbfadd); change it there. -->

# 0058 Macs join a service that afk coordinates, and a session leases what it needs from it

## Status

Accepted, 10 Oct 2026 (AFK-646). Settled with AFK-630 in grilling on 9 Oct.

## Context

Xcode builds and simulators were what loaded the Mac afk runs on most: load peaks of 555, nine simulators booted at once. They were also what tied a session to that one Mac. AFK-634's plan decided (Decided 14) that sessions never run on a Mac. Everything bound to a machine sits behind a Mac service with afk's own API: a coordinator plus an agent per Mac, scheduling across several Macs from the start. What it left open was the shape: how an agent reaches the coordinator, how a Mac proves it is in the pool, how a simulator's picture and input travel, and what a session sees while it waits.

## Decision

1. **An agent connects out over plain HTTP and long-polls.** It sends a hello, a poll held up to 25 s, and reports. There is no socket to keep and nothing for afk to dial. A server restart loses one poll, which matters because afk must be safe to change while it runs. The queue and every job's state are in the store. In memory there is only who is polling and short commands whose callers fail anyway on a restart.
2. **A Mac proves itself with a token the coordinator signs,** not one it stores. A one-time join code, signed and good for an hour, is traded once for the token. The token goes into the Mac's login Keychain through a pipe and is never on a command line. Forgetting a Mac keeps its row as `forgotten_at`, which refuses the token. A re-seeded board (the integration tier) loses no Mac.
3. **The coordinator serves the agent and the setup script.** *Add a Mac…* is one `curl … | bash` command, so a Mac with no afk checkout can join, such as a venue's or a rented one. The agent replaces itself from the coordinator when it is idle.
4. **A simulator is a lease, and its companion listens on TCP.** afk relays each session's existing `IDB_COMPANION` socket to its newest lease, and names every lease's `host:port`, so `idb` works wherever the Mac is. On the Mac afk ran on, until AFK-2282, the lease's set was the session's `AFK_SIM_SET`, so `simctl --set` kept working for a client product's scripts. A session may hold several leases, one screen each. AFK-627 keeps its own recording and assembly proof.
5. **The picture travels over the websocket side port, not HTTP.** The agent sends `sim-video`'s MJPEG to `/mac-stream/<viewer>` with its Mac's token, and afk passes it to the viewer. The sign-in proxy buffers request bodies, so a streaming upload is not an option. Input goes to the companion's gRPC over TCP.
6. **A call waits for its slot, and an impossible job is refused at once.** `open_simulator`, `mac_build` and `mac_test` hold while their job queues, as browser calls hold during a takeover. After 20 minutes they hand back the job and its place in line, to wait on with `mac_job`. A job no Mac in the pool could ever take is refused at once, naming what is missing against what the pool has. The Macs card is where waiting shows. There is no status-bar pill until waits are common.
7. **A build is of a commit on afk's remote.** The Mac fetches it into its own cache and checks it out in a warm per-slot worktree with per-slot DerivedData. A session pushes its branch first to build its own work.

## Consequences

- A Mac joins with one command, and afk's own Mac is just the first in the pool, a *local* one.
- Slots per Mac are the cap on Xcode and simulator load that the Do cap and the load hold could not express. They were a build per 24 GB and a simulator per 12 GB; since the `hub` delivery that carried AFK-9846's change at 17:52 UTC on 26 Nov 2026, once its agent has updated itself, each Mac derives them from the memory its own jobs read ([The parts, joining a Mac, the protocol and placement](../architecture/mac-service/the-parts-joining-a-mac-the-protocol-and-placement.md)).
- Nothing on a Mac is reachable by a session except through the service: the relay, the screens and the job API.
- A build's products stay on the Mac that built them, so an install needs a lease on that Mac.
- ~~A remote Mac's companions listen on TCP without authentication.~~ Superseded in part by AFK-681 (10 Oct 2026): points 4 and 5's TCP companion is gone. A companion listens on its Mac's Unix socket only, and every connection afk makes to one is a tunnel through the lease's agent over the side port, as the picture travels. Each lease's `companion` is now a socket afk listens on. See [The Mac service](../architecture/the-mac-service.md).
- The full account is [The Mac service](../architecture/the-mac-service.md).
