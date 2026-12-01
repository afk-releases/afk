<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Session screens, leased devices, recorded journeys and the finish hold" (aa76b192-6f96-4e69-a31e-00d5caa4958b); change it there. -->

# Session screens, leased devices, recorded journeys and the finish hold

**Session screens (AFK-613).** Nothing opens on the Mac: the session's
Chrome is headless, and the user sees it inside the session instead.
- **The port.** `LiveSession.start` calls `openScreen` (`screens.ts`)
  before each spawn. It takes a port from the OS and writes the config:
  `browser.launchOptions.args` gets `--remote-debugging-port=<port>`, and
  `contextOptions.userAgent` gets a headed Chrome's agent for the installed
  version. Cloudflare challenged `HeadlessChrome`. Chrome still starts only
  on the first browser call, so a closed port means no screen.
  `--idle-timeout 0` keeps the server from closing a headless browser after
  an hour without a call, which a user holding control would cause. The
  screen closes, and its config goes, in `pump`'s `finally`, with the
  process (`closeScreen`).
- **Frames only while watched.** `GET /api/sessions/<id>/screens` lists the
  browser's pages from `/json/list`, with the session's last act (from the
  hold hook) and whether the user has control. The pictures come over
  `pty-server.ts`'s ticketed `/screen/<session>/<page>` channel: afk's own CDP
  client runs `Page.startScreencast` for as long as that socket is open, and
  stops it when the socket closes. Nothing is written anywhere. Each
  thumbnail and the view hold one socket. A folded strip, a thumbnail
  scrolled away, a hidden tab and a closed view hold none.
- **Input.** The socket turns mouse, wheel, key and paste into
  `Input.dispatchMouseEvent`, `Input.dispatchKeyEvent` and
  `Input.insertText`. The server accepts input only while the user has
  control.
- **The click ring.** A `Runtime.addBinding` reports the session's own
  trusted clicks, and the view rings them.
- **The hold.** A `PreToolUse` matcher on `^mcp__playwright__`, with a week's
  `timeout`, records each call as the session's last act. While the user has
  control (`POST /api/sessions/<id>/screens/control {control:true}`), the
  call waits and the session emits `screen_waiting`.
- **Hand back.** Only Hand back (`{control:false}`) releases the hold
  (Decided 9). How the session hears depends on where it is:
  - A held call goes on, carrying `additionalContext` that the page may have
    changed.
  - A session mid-turn with nothing held gets that note on its next browser
    call.
  - An idle session is sent a message in the user's name.
  - `screen_control {held}` marks both moves in the transcript.
- **Kept running for a stored Question** (AFK-10488). A Do's browser is
  `--isolated`, its profile in memory alone, so a park, which ends the pod,
  ends the browser, and Take control would find nothing. So, from the `hub`
  delivery that carried AFK-10488's change at 12:12 UTC on 26 Nov 2026, a Do whose browser Screens offers (`showsBrowser`: a page shown, or the user holding
  control) doesn't park on its own stored Question: `parkOnSitting` parks
  nothing and `wait_for({ sitting: true })` writes no wait, and the Do stays
  live and idle, hearing the answer as a message, or Hand back's. The keep
  has an end of its own (`keepForScreens` in `answer-delivery.ts`, on
  `globalThis`): a check every minute parks the Do on the card's wait, as
  `parkOnSitting` would, once it sits idle with nobody watching it and
  nobody holding control: at once where its browser shows no page, and after
  half an hour (`SCREEN_KEEP_MS`) where it shows one, since its pod and Do
  slot are what queued work waits on. The keep goes once no Question is out,
  its todo holds a wait or a rest or closes, or the session ends. An adoption arms it again where
  Screens still offers the browser. A Do with no page open parks as before.
- **The UI.** `SessionHeader` draws the *Screens* button and the strip
  (`Screens.tsx`). One per-viewer fold key (`afk.screensFolded`) covers
  every session. On desktop the view takes the host's left side
  (`ScreenHost` in Activity, a manager's page and Explorations' list).
  On a phone, or on a page with no host, it is a full-screen sheet with a key
  bar (Paste, Tab, Return, ⌫).
- **A click op driver's screen** ([A click op's driver](a-click-ops-driver.md)). From the `hub` delivery that carried AFK-10221's change at 06:58 UTC on 27 Nov 2026, only the person who approved its run lists it, watches it and takes control of it while the run is live (`screenRefusal`, `controlRefusal`), and its pane draws it inline for them (`SignInScreen`), where a person signs in for the act they approved. From that delivery too, while they hold it or the sign-in is pending, the driver's runner withholds every browser answer (`withholdBrowser`).
- **Take control is for trying something by hand** (AFK-682), but for a click op's sign-in above: tapping a
  simulator, pressing Home and Rotate, driving a page. It is never for
  signing in for the session, since no agent holds a login of its own and no
  session acts in a person's signed-in browser (`SCREEN_RULE`; from the `hub`
  delivery that carried AFK-10228's change at 16:58 UTC on 27 Nov 2026, with Click ops on, `screenRule`
  adds that a person signs in only on a click op's driver). So the hand
  card's *Open the screen* and its one-click *You drive, I'll sign in* reply
  went, and so did the passkey notice and *Open on this Mac* (AFK-610,
  `mac-window.ts`), whose only use was a sign-in the screen could not pass
  through.
- **Under the suite,** `SCREENS_ROOT` is a temporary directory, since tests
  start sessions on real specs with no `AFK_HOME`.

**A session's printers (AFK-644), leased from the Mac service too.** `open_printer` (`tools/printer.ts`, on every product surface) leases a printer a Mac found on its network. The lease is the session's alone, and a second session waits in line for it. `print_on` prints through that Mac, and `close_printer` gives the printer back. The session's process ending gives back every printer it holds and every place in line (`stopPrinters`, beside `stopSimulator`), so a rest or a park frees the printer for whoever waits. There is no screen and no relay: a printer is only ever reached through its Mac. See [The Mac service](../../the-mac-service.md).

**A session's tills (AFK-645), leased the same way.** `open_till` (`tools/till.ts`, on every product surface) leases a physical iPhone or iPad paired with a Mac in the pool, one session at a time. `install_app` puts a build signed with `mac_build`'s `signing` on it, `till` launches, terminates and takes a screenshot, and `close_till` gives it back; `stopPrinters` gives back a session's tills with its printers when its process ends. A till is a screen of its own (`till-<lease>`, kind `till`, `screens.ts`): a still taken again every few seconds while someone watches, with no Take control, since taps are a person's at the till.

**A session's simulators (AFK-611), leased from the Mac service (AFK-646).** Each is a screen beside the
browser, under the same control (`simulators.ts`, AFK-612's record; [The Mac service](../../the-mac-service.md)).
- **How a session gets one.** `open_simulator` (`tools/simulator.ts`, on
  every product surface) asks the Mac service for a lease, and holds while
  every simulator slot is taken (up to 20 minutes). It takes `from` or `device_type`:
  - `from` is a shut-down device in the Mac's default set, by udid or name. It is
    cloned into the session's own set on the lease's Mac, under
    `$AFK_HOME/mac/sims/`, with its apps and data. A booted one is
    refused, since `simctl clone` cannot clone it.
  - `device_type` creates a fresh device instead.

  Either is booted there with no Simulator.app, which never shows a
  private set, and the agent starts its companion on a Unix socket only its
  Mac's user can reach (AFK-681). `another: true`
  leases a second device, its own screen (`sim-<lease id>`), and from the `hub` delivery that carried AFK-11888's change at 20:00 UTC on 30 Nov 2026 none beside a lease a page relay opened on; `fresh: true`
  discards the newest and makes another; `close_simulator` gives one back.
  `install_app` installs a `mac_build`'s app on one. afk keeps no template
  store: a product that wants its app carried keeps a shut-down device of
  its own (AFK-605's answer).
- **Knowing whose.** `sessionEnv` gives every session `IDB_COMPANION`
  (`/tmp/idb/afk-<id prefix>.sock`) and `AFK_SIM_SET` (that set) whether or
  not it opens one. afk listens on that socket and tunnels it, through the
  lease's agent, to the companion of the session's newest lease, wherever
  its Mac is; each lease's own socket (`/tmp/idb/afkl-<lease>.sock`) is in
  `open_simulator`'s answer as its `companion`, for `idb --companion`. A
  lease its Mac ends is dropped, and the session's next `idb` or `simctl`
  call says so. So a
  plain `idb` call reaches only the session's own device, and fails at once
  ("Failed to connect to companion … No such file") before
  `open_simulator`. `simctl` takes `--set "$AFK_SIM_SET"`. The words are
  `SIMULATOR_RULE` in `walls.ts`, in every briefing `HAND_RULE` reaches.
- **Opening Simulator.app is refused, not only asked against** (AFK-628).
  The classifier allows `open -a Simulator`, so the words alone stopped
  nothing. The `^Bash$` `PreToolUse` hook every session carries, the one
  holding simulator calls, denies first a command that opens it: `open -a
  Simulator` (quoted, `.app`, with combined flags such as `-ga`), `open …
  Simulator.app` by path and `open -b com.apple.iphonesimulator`, wherever
  a command starts in a compound one (`simulatorAppRefusal` in
  `simulators.ts`). Its reason points at `open_simulator` and `simctl --set
  "$AFK_SIM_SET"`. It reads only the command as typed: a script that opens
  Simulator.app inside itself is its owner's to fix, and the
  user's own terminal is not a session.
- **idb-companion 1.6.6 is afk's own.** Brew's 1.5.2 cannot stream MJPEG and
  its companion crashes on H.264. `setup-mac.sh`, or the Mac's agent on first use, fetches the release
  tarball, checks the sha256 that `facebook/fb/idb-companion`
  pins, and unpacks it into `<AFK_HOME>/tools/idb-companion-1.6.6/`, about
  128 MB. Brew's is left alone.
- **The picture.** The screen's id is `sim-<lease id>`, which is also its
  page id on the `/screen` channel. Each open socket asks the lease's Mac to
  run one `sim-video stream --encoding mjpeg --scale 0.5 -`, whose bytes the
  agent sends to the side port's `/mac-stream/<viewer>` with its Mac's token
  (it stops when that socket closes) and no `--fps`, so frames come only on
  change. `JpegSplitter` cuts the stream into frames by walking the JPEG
  markers to the scan, and each frame goes after `{type:"frame", w, h}` in
  portrait points.
- **Rotate turns the picture, never the device.** Frames are always the
  portrait framebuffer, so a landscape app arrives sideways. Rotate (`POST
  /api/sessions/<id>/screens/rotate`) turns the screen's `rotation` a
  quarter turn for every viewer, the view draws the canvas turned, and
  presses map back with `toDevicePoint`. idb's proto does carry an
  `HIDOrientation` event, but a watcher should not change the device under
  the session (AFK-605).
- **Input.** While the user has control, the view sends `tap`, `swipe`,
  `text`, `key` or `button: HOME`. These become HID events (`simInputEvents`,
  idb's own key map) over the lease's companion's gRPC `hid` on TCP (`@grpc/grpc-js`, the
  trimmed proto in `idb-proto.ts`), at 1–9 ms a call against ~220 ms for a
  CLI spawn.
- **The hold and the strip.** A `PreToolUse` matcher on `^Bash$`, with the
  browser's week-long timeout, catches any command naming `idb` or `simctl`
  (`isSimulatorCommand`). It holds the call while the user has control. It
  also records the session's last act (`tapped`, `swiped`, `typed`, `opened`
  with the app from a `launch`), and rings an `idb ui tap`'s point for
  whoever is watching. The strip names the screen "iPhone 16 · till", the
  device and the last part of the launched app's bundle id.
- **Kept across a rest.** At process end `pump`'s `finally` calls
  `stopSimulator`, and so does a session left live on its account's usage
  window (AFK-2072). Every lease is given back, watchers' streams and the
  companion stop, and each device shuts down but stays in its set on its
  Mac. Each lease is stamped with one `keptAt` for the give-back (from the `hub` delivery that carried AFK-5199's change at 08:12 UTC on 30 Nov 2026, each lease still up: one already given back whose Mac is still shutting it down isn't, `leaseUp` in `stopSimulator`). From the `hub` delivery that carried AFK-11888's change at 20:00 UTC on 30 Nov 2026, a lease a page relay opened on is deleted on its Mac instead and stamped no `keptAt`, so no revive leases it again ([Simulator leases](../../mac-service/simulator-leases.md)). The
  revived session's first `idb` or `simctl` call leases every device of
  that last give-back again on its Mac, each with its Appium
  (`resumeSimulator` and `keptDevices`, in the Bash hook). Calling
  `open_simulator` again brings back the newest. The Mac's agent deletes the set
  once the session cannot come back: its todo has closed, its row is gone,
  or the set has gone a week unused (`leaseSessionsGone`, *Owning the process tree*).
- **Recording it.** `rec.cjs`'s `sim(name, { udid })` records one of the
  session's leases, by udid or the newest, on whichever Mac holds it:
  `simrec.mjs` asks afk's Mac service to record it there and brings the clip
  back (AFK-695, *Recording a lease* in [The Mac service](../../mac-service/simulator-leases.md)).
  Anything that is not a lease is refused, naming `open_simulator`. No afk
  session loads `rec.cjs` since AFK-1853: it is the kit a product's own
  Playwright run preloads (AFK-1849).
- **Under the suite,** `SIMS_ROOT` is a temporary directory, as
  `SCREENS_ROOT` is.

**The product manager's browser is every session's** (AFK-1853). Its sessions
run the same `sessionPlaywright` server and screen config as any session's,
and nothing sets a spec's screen base, though `openScreen` still takes one.
Until AFK-1853 `roleSpec` gave it the presenter's config,
`presenterScreenBase()`: `plugin/afk/driving/playwright.json`, which loads
`cursor.js` (a cursor that glides to each move and pulses on each press),
`pace.cjs` (about 800 ms at the target before each action) and `rec.cjs` (the
recording helper `page.afk`, AFK-543), keeps the page's sound and forces a
device scale of 2. A deck records nothing now, so none of that is loaded.
The files stay in the plugin, as the kit AFK-1849 and AFK-1861 preload into a
product's own Playwright run.

Both servers carry a per-server `timeout` of five minutes
(`PLAYWRIGHT_CALL_TIMEOUT_MS`, AFK-597). It is the wall-clock bound on each
Playwright call: a call still running then comes back to the session as
`MCP server "playwright" tool "…" timed out after 300s`. The server and its
browser stay up, so the next call reaches the same page, and time between
calls never counts. Without it the bound was the CLI's stdio idle timeout,
30 min (`CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT`, default 1800000; `MCP_TOOL_TIMEOUT`
defaults to days). `browser_run_code_unsafe` awaits its code with no limit of
its own, since Playwright's action and navigation timeouts reach only its
built-in tools, so a client product's 8 Oct rehearsal sat 30 min in one `goto`. Five
minutes, because the longest call meant to succeed was `page.afk.start()`,
while decks recorded journeys (until AFK-1853): up to 180 s compiling the
audio tap on first use, then 30 s per simulator.

Since AFK-565 no session keeps the user's own `playwright` entry. Every
other MCP server and plugin comes from the settings a session loads, the
user's own and the project's (`settingSources: ["user", "project"]`), and a product's sessions start in its workspace folder
(`productCwd`), which sits outside every repo. So a
`<workspace>/.claude/settings.json` scopes a plugin or MCP server to one
product's sessions without touching its repos. One client's website product
turns the Vercel plugin on, and the user's settings keep it off everywhere else (AFK-591). A
plugin MCP server that needs a sign-in makes the CLI tell every headless
session to report it, and sessions do.

**Decks record no journeys and take no stills** (AFK-1853, decision 24 of
AFK-1826's plan). Until then a deck's assembly rehearsed each journey in a
`rehearsal` subagent of the product manager's own (AFK-479). The subagent read
the slide's brief and the drive that last passed with `read_journey`,
recorded every surface through `page.afk`, attached the composed clip with
`attach_recording`, and kept the drive with `save_journey_script` (AFK-490,
AFK-519, AFK-545, AFK-1260, AFK-1720). Assembly took a still slide's
screenshot itself (AFK-537). One product's assemblies re-recorded 11–20
journeys a day at $96–194 a day, and no gate read the clips, so all of it
went:
- The product manager's spec carries no `agents`, so no session has a
  `rehearsal` subagent, and its browser is a plain one (above).
- `add_slide`'s kind takes no `journey` or `still`, and neither `add_slide`
  nor `edit_slide` takes `brief`, `steps` or `drive_from` (AFK-3480, 9209fe8,
  after a release in which they were taken only to be refused, AFK-783).
  Both kinds are in `NEVER_CARRIED_KINDS`, so no deck carries one forward.
- `read_journey`, `save_journey_script`, `attach_recording` and
  `hold_over_slide` are not served (AFK-3480, 9209fe8). So `holdOverSlide`
  and attach_recording's upload path are gone too: the runner composes no
  clip (`composeHere`), the upload protocol has no `clip` kind, and
  `uploads.ts` has no `composedFor`. `journey-script.ts` and `clip-attach.ts`
  are gone, and so are the store's drive code (`slideScript`,
  `slideScriptBase`, `savedDrivesIn`, `saveSlideScript`, `driveFrom`) and the
  rehearsal timing (`markRehearsalStarted`, `longestRehearsal`). A slide's
  `waiting` outcome is only a past deck's record.
- Step 20261104001838 drops `demo_slides.script`, `script_base` and
  `rehearsal_started_at` (contracts 20261028215154). `demo_slides.brief`
  stays as a column nothing reads or writes; dropping it is AFK-4928, held
  below upkeep's floor since 15 Nov 2026, now that every place runs a
  release carrying 9209fe8.
- Past decks keep their journey slides and clips and their still slides and
  pictures. The stage plays such a clip (`ClipPlayer`), `/api/slides/[id]/clip`
  serves it, and the hourly sweep deletes it 30 days after its deck was held
  or replaced. `recordSlideClip` is the store's write a past clip came
  through.

Journeys come back as the product's own tests, recorded and accepted in the
Inbox (AFK-1861, AFK-1862), and stills as Inbox items (AFK-1866).


**`page.afk`, the recording kit** (AFK-519, from AFK-517's probe; AFK-543).
It is `plugin/afk/driving/rec.cjs`, which `playwright.json` loads as an
init-page beside `pace.cjs`. It runs in the MCP's own Node process, which
`run_code` can't `require` from, and every `browser_run_code_unsafe` reaches
it on Page's prototype. The `rehearsal` subagent recorded through it until
AFK-1853. No afk session loads it now: it is kept as the kit a product's own
Playwright run preloads (AFK-1849, AFK-1861). The probe's rules live in the
code:
- `begin()` makes a fresh raw directory and discards whatever an earlier
  rehearsal left in this browser.
- `open(name, { url, viewport, label })` makes a web surface its own context:
  - at the viewport it is given, refused without one;
  - `deviceScaleFactor` 2, with `cursor.js` added by `addInitScript`, since
    the config's init scripts reach only the MCP's default context;
  - its screencast sized by `screencastSize` (AFK-1411): about the largest
    the clip ever draws the surface at, where it fits the 1920×1080 frame
    alone, never past 2×. A 1280×800 surface records at 1600×1000 (scale
    1.25), not 2560×1600, and the clip draws it at 1587×992 at most either
    way. The size keeps the viewport's proportions exactly, both sides even,
    since Chrome floors a frame into the size asked for and Playwright pads
    the shortfall in gray. Where the next such size up is more pixels than
    the frame's box it takes the one below (1366×768 records at 1×, drawn
    at 1× rather than 1.29×), and 2× where neither exists (1179×820). The
    surface's `scale` in `stop()`'s video is this one. `rec-size.test.ts`
    holds its copy of the frame to `clip-layout.ts`;
  - the sign-in carried from the calling page by `storageState`;
  - one page per surface.
- `sim(name, { udid, label, rotate })` declares a simulator: one of the
  session's leases, by udid or the newest, with the screen scale its lease
  reports. Its recording comes back with the screen's turns (AFK-677): the
  lease's Mac reads SpringBoard's "Active interface orientation changing …
  to landscapeRight (3)" lines from the device's unified log as it records
  (the last since boot for the opening one), so a turn the device or an app
  made is caught, and a portrait-only screen with the device sideways is
  not. `stop()` hands them back as the source's `turns`, so each stretch
  plays upright. `rotate` is an override, one quarter turn for the whole
  recording, for a device whose log says nothing.
- `start()` starts every recorder, each with its t = 0:
  - the sound tap, `aptap.mjs`: a Core Audio process tap on the MCP's Chrome,
    a direct child of that process. `aptap.swift` is compiled with `swiftc`
    on first use into `AFK_HOME/bin/aptap-<source hash>`. A missing grant
    fails here, by name.
  - each simulator, through `simrec.mjs`, recorded on its lease's own Mac,
    whose t = 0 is when that Mac says the recording started (AFK-695);
  - each page's `screencast`, never MCP's video tools, which need
    `--caps=devtools` and record only the current tab.
- `step(n, act)` marks the step as it begins, then acts, with the pages
  named. An act still running after 90 s (`STEP_MS`; steps run 15–30 s) fails
  as `afk: step <n> did not finish within 90 s`, so replay or repair takes
  over at that step (AFK-597). The act cannot be cancelled and may still be
  acting on the page then. A step driven over Bash (a till script) marks itself with
  `afk_mark <n>`, the shell function `begin()` returns as `marker`
  (`node driving/mark.mjs <dir>` underneath), into the same directory. A
  function, not a variable, because zsh does not word-split `$VAR`. A
  step marked twice keeps its later mark (AFK-545), so a step repaired
  after a failed replay is chaptered at the attempt that passed.
- `stop()` waits until the last mark + 4 s, the clip's tail, so a stop
  batched with the last step can't cut it short. It then stops the
  screencasts and SIGINTs the simulators and the tap, all at once. It returns
  the recording's `video`, `audio` and `marks`, the sources `composeClip`
  takes. It waits on the
  recorders for at most 240 s, inside the Playwright call's 5 min bound
  (AFK-1388). A screencast's encoder can fall behind on a busy machine and
  flush only at stop, and a simulator's clip can take six minutes to come
  back (AFK-928). playwright-core writes every frame to ffmpeg's stdin with
  no backpressure, and Chrome's frame is acked once written, so a lagging
  encoder's backlog sits in the Playwright server's own memory as JPEG
  buffers. Measured on the M5 on 19 Oct 2026 (AFK-1411), six 30-minute
  drives of a 1280×800 surface at once: at 2560×1600 each server held up to
  1.45 GB of frames (1.65 GB footprint, much of it compressed or swapped, so
  RSS read under 1 GB), and 24 min of `stop()` drained only 0.2 GB of it;
  at 1600×1000, with the machine busier, the backlog peaked at 195 MB and
  every `stop()` returned in 3 s. Where a recorder is still writing its file at 240 s, `stop()`
  returns `pending`, naming it, and no sources. The recorders carry on, and
  calling `stop()` again waits on them once more. `close()` and `start()`
  refuse while anything is pending.
- `abort()` is for a failed journey and `close()` for after the teardown.

**The kit's sound tap needed System Audio Recording Only for afk's LaunchAgent
node** (`~/.nvm/versions/node/<version>/bin/node`), which was the process
macOS held responsible for everything a session ran on the M5, until AFK-2282. The user granted it on
5 Oct 2026, in System Settings › Privacy & Security › Screen & System Audio
Recording. Without it, `AudioHardwareCreateAggregateDevice` hangs with no
prompt, so `aptap` exits with code 3 after 5 s naming the grant. node is
signed, so the grant probably survives an nvm upgrade from the same signer.
That is unverified: after a node upgrade, check that a tap starts (`node
plugin/afk/driving/aptap.mjs /tmp/t.wav <any Chrome pid>` prints
`recording`).

By-eye checks are no part of assembly since AFK-1953: each is an Inbox item
the UX manager puts, and its state is set up when the person presses *Set it
up*, or, from the `hub` delivery that carried AFK-11897's change at 20:00 UTC on 30 Nov 2026, by its own first step where it is put with `set_up: steps` ([Device checks in the Inbox](../../inbox/device-checks-in-the-inbox.md)).

That reversed [ADR 0021](../../../adr/0021-an-exploration-names-itself-and-ends-itself.md): **no
session declares its own finish any more.** `end_session` went from the two
exploration surfaces, the codebase pass and an epic's Chat, and
`SESSION_FINISH_RULE` went with it, replaced by nothing. What is left of the
tool is a todo's, and it is the board's: `stop: true` takes the card off
Activity and the call without `stop` parks it, both of them the user's
instruction and neither observable by any classifier. A Do is untouched —
`close_todo` is a write with an outcome, and its absence is the ready sweep's
halt rule.

The evidence was the replay, not the shadow record the plan expected: the
deployed release predated AFK-267 by nine commits, so the store held no `rest`
events at all. `scripts/replay-rest-verdict.ts` was run instead over all 120
turn-ends ever logged that called `end_session` without `close_todo`. On these
four surfaces, 104 of them, the verdict agreed 94 times, said `needs_you` 8 and
`stalled` 2, and parsed every one. **All eight `needs_you` were the classifier
being right** — a session ending itself with an ask still open, "the four
candidate todos above are waiting on your word" — and both `stalled` misses
fail safe, since `stalled` reads *needs you*.

Three things hold the ending back, and each of them simply leaves the session
as it is today:

- **The ten-minute hold.** Ending at once would undo the section above: an
  ended row carries no verdict, so the `finished, unread` ground would never
  paint and its push would never send. It is also what makes a wrong verdict
  nearly free — of 45 exploration turn-ends that read `finished` and then began
  another turn unasked, the median idle was 2.9 minutes, so ten never reaches
  seventeen of the 25 that would be ended. *Read* deliberately does not shorten
  it: the likeliest moment to reply is just after reading.
- **Any turn beginning inside the hold**, through `turnBegan` — which every
  way a turn can begin passes through, because they all call
  `setStatus("running")`.

**Where the holds live** (AFK-1107). The finish hold, the close nudge, the ask
nudge, the park, the `waiting` ceiling and the idle hold on a role's or an exploration's session (AFK-8246, AFK-8272) share one shape: armed at rest,
cancelled when any turn begins, re-checked when they fire, rebuilt on adopt.
They are decided by one pure function, `step(state, event, now)` in
`rest-holds.ts`, over the events `turnBegan`, `rested` (a verdict landed:
judged, carried or a peer's), `settled` (the turn handed to its verdict),
`viewerLeft`, `fired`, `released`, `adoptedNudge` and `adopted`; it returns
the state after and the effects `arm`, `cancel`, `send`, `end` and `lift`.
Its state is when each armed hold is due, the ask nudge's word and the
ceiling's `waitingSince`, so it can be rebuilt from a session's log.
`SessionAtRest` (`session-at-rest.ts`) owns the verdict, its read flags and
the holds' timers, gathers the facts each hold re-checks before stepping
(the todo, the job, `endsOnFinish`), and runs the effects through its live
session. The classifier calls stay on `LiveSession` and report each verdict
into it. A timer armed again while an earlier one was reading its facts
wins: the earlier one acts on nothing. The decisions are table tests in
`rest-holds.test.ts`; `session-manager-*.test.ts` keep one wiring test per
hold and the adoption tests. `pump`'s result branch is one call,
`turnEnded`, which runs the end-of-turn parks in order (the sitting, a hold,
an owner change, a cell's pause, the usage window, a stamped scheduled pass)
before presence is spent.
- **A Do still asking.** An origin answering routed questions rests between
  batches, and those rests run to minutes, so a hold alone would end it in the
  gap it exists to answer through. `revivedBy` is now a `Set` on **every**
  origin rather than only on one the platform revived — `routeToOrigin` wrote
  it through `?.` before, so a live origin recorded nothing — and the fact it
  used to carry beside that, *the platform woke this one and owes it a
  put-back*, moved to `wokenByRoute`, which is what `endIfReleased` reads.
  [ADR 0022](../../../adr/0022-a-dos-questions-go-to-the-session-that-filed-its-todo-first.md) is unchanged.

The ending is recorded as a `session_ended` event reading `{ by: "finished" }`,
beside the `{ by: "you" }` the End control writes.
