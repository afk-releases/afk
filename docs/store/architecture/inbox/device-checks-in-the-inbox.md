<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Device checks in the Inbox" (9aec5441-02ad-4dd4-9d68-e0b9d8d097a4); change it there. -->

# Device checks in the Inbox

A device check is one thing on the UX manager's list of what can only be settled by looking on a real device. It waits in the Inbox as an item of its own, kind `by_eye` (AFK-1953, P4 of AFK-1909's plan). No deck takes one: `add_slide` refuses `by_eye` in words, and past decks keep theirs as history.

Until AFK-11897 every screen called it a *By eye* check. From the `hub` delivery that carried AFK-11897's change at 20:00 UTC on 30 Nov 2026, every screen a person sees calls it a *Device check*, and the kind's icon is lucide's `MonitorSmartphone` (the words on each surface are under *The names*, below). The tools (`read_by_eye`, `put_by_eye`, `by_eye_set_up`, `withdraw_by_eye`), the store's `by_eye` kind and table, and `.afk/environment.yaml`'s `by_eye` key keep their names, since sessions and products already use them.

## Where a check looks

A check looks at the delivery target the product's `.afk/environment.yaml` names under `by_eye`. From the `hub` delivery that carried AFK-10070's change (afk 2b5020d) at 12:12 UTC on 26 Nov 2026, no product keeps an integration (AFK-5519, AFK-10070), so a product that declares an environment and names no `by_eye` has nowhere a person can look (AFK-10070, on the UX manager's call): `byEyeEnvironment` is null for it, `put_by_eye` refuses it in words naming `by_eye` (`nowhereToLook`), `read_by_eye` gives its `environment` as null, and the by-eye sweep passes it by. A product that declares no environment, or whose declaration doesn't parse, looks at its newest landing, under the name `integration` its checks have always been stored with. afk's file names `stg-hub`, staging's hub, whose board is a fixture board (*How afk sets a check up*, below):

```yaml
by_eye: stg-hub
```

`spec.ts` reads `by_eye` from the top level. It treats `integration` as left out. It refused `demo` until AFK-1869 retired the demo environment; `demo` is now only a target's name like any other. `byEyeEnvironment` (`by-eye.ts`) answers which.

When that environment last received something, `byEyeReachedAt` reads:
- for a named target, its newest delivery in afk's delivery record (`lastDelivered`);
- for a product declaring none, or whose declaration doesn't parse, its newest landing (`lastLandedAtOf`, one statement for every such product).

## The record

Each check is a row of `by_eye_checks`. It holds:
- the UX manager's name for the list item, kept trimmed with no closing stop and matched ignoring case;
- title, question, what to bring and steps;
- a picture (`asset:<id>`, stored on one of the product's todos);
- the todo that owns the surface;
- a line saying where the change came from;
- the environment it looks at;
- the set-up's ask and stamp;
- how it was settled: `accepted`, `redirected` with the person's words, or `withdrawn` with the UX manager's.

From the `hub` delivery that carried AFK-11897's change at 20:00 UTC on 30 Nov 2026, it also holds `set_up`, how the check is set up: `steps` where its own first step makes the state, or `ux_manager`, where the UX manager sets it up on *Set it up*. `put_by_eye` takes it as `set_up` and defaults it to `ux_manager`, and every check put before it is `ux_manager` (migration `20261130105453_by-eye-set-up`).

A partial unique index lets one check wait per product and item, so nothing is put twice. A settled check stays as the record of what that answer found. The next check of the same item shows it under *Before*. `by_eye_sweeps` keeps the sweep's last run on each product.

The list itself stays where it was: in the UX manager's UX standard and Design system, its own documents. The UX manager's tools are `read_by_eye`, `put_by_eye`, `by_eye_set_up` and `withdraw_by_eye` (`tools/by-eye.ts`).

## The daily sweep

The `by-eye sweep` clock (`by-eye-sweep.ts`) ticks hourly and shows in `/api/status/clocks`. It wakes each product's UX manager with one ask, at most once a day. It does so only where the UX manager is on and something has reached the check's environment since the sweep's last run on that product. On a product never swept, any arrival counts.

The wake (`byEyeSweepTask`) has the UX manager put to the Inbox each item whose change is there now. It withdraws a waiting check whose item has left the list, and sets nothing up.

The wake is `scheduled` and `waitsForMoney` (AFK-1948). A refused wake stamps nothing, whether refused for being already live, adopting, paused or short of money, so the sweep stays due. On a copy of afk, and any server run with `AFK_TIER=1`, a clock's wake starts no session (`tierWakeQuiet`). A server of your own with `AFK_TIER_WAKES=1` beside it wakes as the real board does.

## The Inbox item

The Inbox's one read for these items is `waitingByEyeChecks`, one statement for every product. Each item carries only what its row draws: key `by_eye:<id>`, from "*product* UX manager", the title as subject, the question as snippet, and `byEye: { id, environment }`.

The pane (`ByEyeBody` in `InboxByEyePane.tsx` at a commit carrying AFK-8066, in `InboxView.tsx` before it) reads the rest as it opens, from `GET /api/by-eye/<id>` (`byEyeItemOf`). In order it shows:
- the line;
- the question;
- what to bring;
- the set-up box, which reads *Set up HH:mm* with the UX manager's line;
- the steps beside the picture;
- *Before*;
- Accept and Redirect….

Where the environment received something after the set-up stamp, the set-up box says it was redeployed since and offers *Set it up again*. Below `lg` the box and the steps stack. History keeps each settled check as *Seen by eye*, *Redirected: …* or *Withdrawn by the UX manager*.

From the `hub` delivery that carried AFK-11897's change at 20:00 UTC on 30 Nov 2026 (design [Device checks in the Inbox: links, set-up and the name](design:1028bc4a-9a1a-46d1-9c84-88f67acaddd9@3)), the pane and the row read as follows:
- **The line under the title** reads *On <environment>* before the check's own line, the environment a link to the address its delivery target records (`spec.place.url`, read by `byEyeItemOf` as `environmentUrl`), opening a new tab and ending in ↗. The pane's byline reads *put <when>*.
- **Links in steps.** A step may carry a Markdown link, `[words](address)`. An http or https address shows as a link at the size of the words around it, opening a new tab and ending in ↗ (`StepText`, `stepParts` in `step-links.ts`); a link with any other scheme, or none, shows as its words alone.
- **The set-up box** shows only on a `ux_manager` check, to a person who steers its product. A `steps` check has none. The box reads one of four ways: *Not set up yet*, dashed, with *Set it up on <environment>*; *Being set up, asked HH:mm*, in blue with no press; *Ready to check*, in green, with *Set up at HH:mm* and the UX manager's line (or that the environment was redeployed since), *Open <environment>* where the address is known, and a quieter *Set it up again*; or, in peach, "Not set up: the UX manager didn't finish setting it up. Set it up again, or follow the steps yourself.", with *Set it up again*.
- **The line beside Accept** reads "Accept, and it's marked checked on a device. Redirect goes to the UX manager, which files what you found.", and History keeps an accepted check as *Checked on a device*.

## How a set-up stands, and how it ends

From the `hub` delivery that carried AFK-11897's change at 20:00 UTC on 30 Nov 2026, where the UX manager's set-up stands rides on the item as `byEye.setUp`, `{ state, at }` (`setUpStateOf` and `byEyeSetUpNow` in `by-eye-set-up.ts`), absent on a `steps` check and on one nobody asked to set up:
- **being set up**, from the press until something below ends it;
- **ready**, once the UX manager stamps it with `by_eye_set_up` (a stamp at or after the press);
- **not set up**, where the UX manager's turn on the press ends without a stamp, or nothing stamps it within `BY_EYE_SET_UP_BOUND_MS`, 30 minutes from the press.

From the `hub` delivery that carried AFK-11897's change at 20:00 UTC on 30 Nov 2026, afk finds the turn on the press in the store: the `by_eye_set_up` event `tellRole` wrote into the UX manager's session when the press's words reached it, the first since the press, and the first `status` that session records after it at rest or past one, `idle`, `ended` or `error` (`byEyeSetUpTurnEnd` in `store/by-eye.ts`, two indexed reads of small rows; on the hub's seven heard presses to 30 Nov 2026 that status came within a second of the turn's `result`, which a read could reach only through every message of the turn). From that delivery, only an open item whose newest press has no stamp pays them, inside the bound and past it alike, so the Inbox's read costs nothing more for any other. From that delivery, a turn that ends before the bound dates the failed set-up at the turn's end, and the bound dates it only where no turn ended before it, so the moment never moves once either has come, and the item comes back once. The bound comes from the role's recorded wakes: on its five presses of 26 and 29 Nov 2026 it stamped 9 to 119 s after the press, and the turn holding each press ran 218 to 1,216 s before it ended, so 30 minutes never cuts off a turn that could still stamp. From that delivery, the bound catches a wake that never came up, or a turn that never ends.

What each state does to the item, from the `hub` delivery that carried AFK-11897's change at 20:00 UTC on 30 Nov 2026 (until then a check had no set-up state, and *Set it up* only stamped the ask):
- **Being set up**: from that delivery the item waits on nobody, and `countedInboxItems` (`domain/activity.ts`) leaves it out of every count and the push: the page header's *For you* count, each tab's own count, the nav rail's and the tab bar's badge (the summary's keys, `inbox-summary.ts`), Overview's *Needs you* tile, the browser tab's count, `inboxCount`, and the push tick. From that delivery it stays in `openInboxItems`, so the Inbox still lists it, under *Being set up* at the foot of the tab that holds it, greyed, reading *The UX manager is setting it up on <environment>, asked HH:mm* (on a phone, *Being set up, asked HH:mm* in place of the kind). From that delivery the push tick keeps its stay open, so History gets no row for it, and marks nothing of it seen.
- **Ready** or **not set up**: from that delivery the item is dated at that moment, so it is back at the top of its tab, and unread to anyone who opened it before. From that delivery the moment is its appearance in the push record (`appearanceOf` in `inbox-push.ts`), so it arrives anew, even within `INBOX_RETURN_MS`, and pushes once: alone, the title is From and the body *Ready to check: <subject>*, or "Not set up: the UX manager didn't finish setting it up. Set it up again, or follow the steps yourself."; gathered, *a device check ready on <product>: <subject>* or *a device check not set up on <product>: <subject>*. From that delivery its row reads *Ready to check, set up HH:mm* in green, or *Not set up* in peach. From that delivery a check stamped before its push record began adopts no appearance, so the release carrying the change pushes nothing old.

## The presses

*Set it up*, Accept and Redirect are POSTs under `/api/by-eye/[id]/`. Each is `steer` at the check's product (`scopeOfByEye`) in the route manifest, and is refused to any machine (`refuseMachine`). A session's token reaches only its own runner's routes (`runnerReaches`). The pane's GET is `read`.

Off a hub, loopback is the machine's one person before any token is read, so a process on that machine reaches these routes as it reaches every person-only one.

Each press reaches the UX manager through `tellRole`, as the user's words. That tells a live UX manager, or wakes one, and keeps the words until it hears. A press never waits for money.
- **Set it up** stamps the ask. The UX manager sets the state up with the product's own set-up, then calls `by_eye_set_up` with a line.
- **Accept** settles the check as seen by eye. The UX manager takes the item off its list, or marks it verified.
- **Redirect** carries what the person found. The UX manager files it, or adds it to the todo that owns the surface, and keeps or rewords the item so a later sweep puts it again.

From the `hub` delivery that carried AFK-11897's change at 20:00 UTC on 30 Nov 2026, *Set it up* is refused with nothing stamped where the check's own steps set it up, and where the product's UX manager is off, in the words "The UX manager is off, so nobody can set this up. Switch it on, or follow the steps yourself.", which the box shows; the item stays where it was, counted. From that delivery too, Audit keeps each of the three presses as a decision of kind `answer` on the product, on the todo for the surface: *asked for device check "<title>" to be set up*, *accepted device check "<title>"*, and *redirected device check "<title>": <words>*.

A product's Ops policy may license the set-up's writes on the strength of the press.

## The names

From the `hub` delivery that carried AFK-11897's change at 20:00 UTC on 30 Nov 2026, the words on each surface are:
- the Inbox row's kind and short word, and the pane's chip: *Device check*;
- Overview's count words: *device check*, *device checks*;
- a gathered notification for a new check: *a device check on <product>: <subject>*;
- the UX manager's wakes: *Device check · <day>* (`BY_EYE_LABEL`) and *Device-check sweep · <day>* (`BY_EYE_SWEEP_LABEL`);
- the accessibility reading's name for the place: *a device check*.

## How afk sets a check up

An item's state is made either by the UX manager on the press, with the product's own set-up, or by the person alone, by steps the item gives; the list says which.

For afk the person's steps make it, since the UX manager can't reach staging's board: no allow-list row names its host, and the Ops policy admits a session there only by its deliveries, a journey replay, the soak's load and a Do's proof (AFK-4868). From the `hub` delivery that carried AFK-4868's change at 06:58 UTC on 27 Nov 2026, and on staging's board from the `stg-hub` delivery before it, a fixture board keeps one Fixture todo for each item that needs a state made. `hub-seed.mts` keeps them at every boot (`ensureByEyeTodos` in `hub-seed-by-eye.ts`), only where the store holds the fixture seed's stamp, since a hub seeds its board once and keeps it, so a change to the seed itself never reaches staging's. Each is titled *By eye: …*, which keys it. It is kept stopped, so no sweep starts it. Its body carries an `afk-script` block, and the sessions on a fixture board run the scripted CLI, so the person's Start runs a scripted Do that makes the state and calls no model. Each Do ends by closing its todo, and the next boot reopens it, stopped, under the same ref, so an item's steps name one todo; a todo a Do is on is left as it is. The five, and what each Do does:
- *By eye: a live screen to take control of* (item 1): opens a page with two fields in the session's browser, then holds its turn open for 15 minutes with a shell step, so the screen stays live to take control of; a rest would draw the ask nudge, and a Do still resting after it is parked, which ends its browser.
- *By eye: a long transcript* (item 2): writes 300 rows of a paragraph each.
- *By eye: a session that read a design* (item 3): writes a two-board design with a shell step, publishes it on its todo, which draws its stills in the session's cell, and reads it back, so its transcript holds each board's picture; a design the seed published on the hub has no stills.
- *By eye: an Inbox item while the phone is locked* (item 4): waits a minute, puts a `for_user` Question in the Inbox and parks on it; the person's answer revives it to close its todo.
- *By eye: a todo due tomorrow* (item 5): files a Fixture todo scheduled for the next day on the board's calendar, so the press comes the day before.

From the `stg-hub` delivery that carried AFK-11897's change at 17:53 UTC on 30 Nov 2026, each is titled *Device check: …* instead (*Device check: a live screen to take control of*, and so on), and the boot finds one still under its *By eye: …* title and renames it in place, so it keeps its ref and nothing new is made (`formerly` on each `ByEyeTodo`). From that delivery the Question item 4 asks has the header *Device check*, the todo item 5 files is *Device check: due today*, and each Do ends what it makes with a message of its own saying it has started or is ready and what to do next: item 1 *Ready: take control of my screen now…*, item 2 *Ready: scroll up through these 300 rows now.*, item 3 *Ready: scroll up to the design's pictures, in the result above.*, item 4, first, *Started: lock your phone now. A Question arrives in your Inbox in about a minute.*, and item 5 *Ready: a todo surfacing tomorrow is filed…*. From the `hub` delivery that carried AFK-11897's change at 20:00 UTC on 30 Nov 2026, afk's checks are put with `set_up: steps`, so their pane offers no *Set it up*.

From the `hub` delivery that carried AFK-12414's change at 16:07 UTC on 4 Dec 2026, and on staging's board from the `stg-hub` delivery before it, a person's Revive on one of these todos makes the state afresh, where it used to carry the old Do on from where it stopped. Each script ends on a turn opening with `again` ([Scripted sessions on a pinned copy of afk](../checkout/scripted-sessions-on-a-pinned-copy-of-afk.md)), which runs the turn before it again. On item 4 that turn closes the todo only where the message reviving the Do quotes the Question, as the answer's revival does; a Revive with the Question unanswered takes the earlier Question back and asks a new one a minute later. Items 1, 2, 3 and 5 close their todo as their only turn ends, so their `again` turn runs only on a Revive of a Do ended part way, such as item 1's by End during its 15 minutes, and sets the state up again. A todo a Do is still on keeps the body the boot found, so on a board whose Do on item 4 still waits on a Question asked before that delivery, Revive closes it as before; *Start a fresh Do* in ⋯ runs the new script.

The UX manager's *Set it up* on such an item has nothing to make, and the steps say what the person starts.

## The fixture board

afk's stand-in on the fixture board holds one open device check, seeded in `seed-tier.mts`'s Inbox block (AFK-2814), so the accessibility check draws the pane. The stand-in's UX manager is off, so no sweep wakes for it. A copy of afk at a commit carrying AFK-11897's change also holds two device checks on Fixture from the same block, so it shows both panes: one whose own steps set it up, with a step linking an https address, and one the UX manager sets up on *Set it up*. Fixture's UX manager is off until a person switches it on, so until then that press is refused in the words under *The presses*.
