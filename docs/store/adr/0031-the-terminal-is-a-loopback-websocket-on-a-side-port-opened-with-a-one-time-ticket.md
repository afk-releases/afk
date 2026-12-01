<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0031 The terminal is a loopback websocket on a side port, opened with a one-time ticket" (eaf66e22-3d82-4daa-aaae-d98d0e8695a7); change it there. -->

# 0031 The terminal is a loopback websocket on a side port, opened with a one-time ticket

**Status:** accepted, 2026-09-18 (AFK-273, epic AFK-272).

*On a hub (`AFK_HUB=1`) the terminal is each person's own shell pod, reached by exec, and the side port is routed through the door's `/ws` on the board's hostname: [ADR 0083](0083-a-persons-terminal-on-a-hub-is-a-shell-pod-of-their-own-reached-only-by-exec.md) (AFK-1124). Everything below was a Mac's. Since then the bookkeeping around each pty lives in `src/lib/shell-host.ts`, which `terminal.ts` and the hub's shell pods shared until AFK-2282's part 4 (afk 5301557, 10 Nov 2026) removed `terminal.ts`. Since then a terminal is a hub's shell pods only: off a hub the terminal routes answer 409, and the side port's `/pty/<id>` answers `gone`. The side port and its ticket still carry `/live` and the hub's shells.*

afk has a terminal: a real login shell on this Mac, drawn with xterm.js — in a drawer along the bottom of every page at `lg` and above, and below that as a full-screen sheet with a key bar over the keyboard (AFK-275). That is presentation only; both read one set of shells from one provider and reach them the way this records. This records the three decisions that shape how it is reached, because each was forced by something that is not obvious.

## The websocket is on a second port, not inside Next

Next's route handlers never see an HTTP upgrade. The usual answer is a custom `server.js`, and afk cannot have one: `output: "standalone"` is what the hub image and `scripts/serve.sh` run, and Next refuses to combine the two.

So `src/lib/pty-server.ts` starts a plain `node:http` listener of its own, from `src/instrumentation.ts`, as a fourth entry beside the three clocks — tried on its own and logged on failure, like each of them. Same process, so it shares the shell map in `src/lib/terminal.ts` with the HTTP routes that create shells; different port, so it can answer an upgrade.

Since AFK-651 the upgrade is also asked the sign-in gate's `whoIs` before the ticket is spent ([ADR 0055](0055-one-sign-in-gate-decides-who-every-request-is.md)), so another tailnet user is refused even holding a ticket. It is given the same lookups the proxy gives the gate, `macPerson` among them, because without it a tailnet login names no person and every upgrade through Serve is refused while loopback still gets in (AFK-1200). A refused upgrade reaches the browser only as a close that never opened, so the drawer reports a standing refusal after three of those in a row, once the ticket minted, and keeps retrying underneath.

Production binds **2352**, fixed, because the Tailscale Serve mapping has to point at a number that does not move. `AFK_PTY_PORT` overrides it; everything that is not production takes an ephemeral port, so two dev servers never fight over one.

It routes on the path — `/pty/<shell id>` — rather than assuming everything arriving is a terminal, and that is what let AFK-274's nudge channel join at `/live` on the same listener ([ADR 0032](0032-the-browser-is-nudged-from-the-stores-write-seam-and-the-poll-is-a-fallback.md)).

## It binds loopback, and the tailnet reaches it through one Serve mount

A terminal is the whole machine, so the listener is `127.0.0.1` and nothing else. Remote reach is Tailscale Serve, which already fronts afk with a real certificate inside the tailnet.

The mount is **`/ws` over the whole side port**, not one path per channel. Measured on this tailnet on 2026-09-18, because none of it is documented:

- Serve **does** pass websocket upgrades on a path mapping.
- Serve **strips the mapped prefix**. Mapped at `/pty`, a request for `/pty/shell-42` arrives as `/shell-42`.
- Serve forwards `Origin` intact, which the check below depends on.

The strip is why the mount is `/ws`: the browser asks for `/ws/pty/<id>` remotely and `ws://127.0.0.1:<port>/pty/<id>` locally, and the server sees `/pty/<id>` both ways. One routing rule, no local-versus-remote special case — and it paid for itself the same day: AFK-274 added `/live` as a handler, with no second mapping and no change to the Mac's Serve configuration.

## A one-time ticket, and an Origin check on the upgrade

**Websockets are not subject to CORS.** Any page open in any browser on this Mac may connect to a loopback port, and a port that hands out shells cannot defend itself with response headers. Two things close it, and both are needed:

- **A ticket.** The page POSTs to `/api/terminal/ticket` and gets back a ticket and the port. A foreign page can send that POST; the same-origin policy stops it *reading* the reply, so it never holds a ticket. That route must therefore never grow CORS headers, and has no `OPTIONS` handler.
- **The `Origin` on the upgrade** must equal the origin the ticket was minted for.

A ticket is single-use and lives 30 seconds, and it is spent even when the origin turns out to be wrong, so a guessed ticket cannot be retried against a second origin. Verified: a connection carrying a good ticket under a foreign `Origin` is refused with 403.

## What follows from it

- **Nothing is persisted.** Each shell keeps 256 KiB of recent output in memory for replay on reattach, dropped from the front at a newline so a replay never opens mid escape sequence or mid UTF-8 character. It is never written to the database or a log — stricter than run output, which is already ephemeral, because a terminal is where secrets get typed.
- **A shell ends only** when you close its tab, its process exits, or afk restarts. There is no tmux, so a restart of afk takes the shells with it. At most 16 live at once.
- **Two browsers may attach to one shell** and both may type. That is the point of the shells living in the server: the laptop and the phone are two windows on one shell. A pty has one size, so the last resize received wins, and a view that is not on top sends none — which is also why the phone's keyboard resizes the shell for the desk as it opens.
- **node-pty ships a darwin-arm64 prebuild**, so no compiler is needed — but its published tarball carries `spawn-helper` without the executable bit, and without it every spawn dies `posix_spawnp failed`. `terminal.ts` chmods it at first use: a copy of the build keeps a mode faithfully and cannot add one the tarball never had. Its binaries are loaded by a computed `require`, invisible to file tracing, so `next.config.ts` names the platform directory in `outputFileTracingIncludes`.
