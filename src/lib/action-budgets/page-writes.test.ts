import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { ROOT } from "../guardrails/imports";
import { OWED_ALERTS, OWED_PRESS_CEILING, OWED_RECORDED, OWED_SAYS, RECORDED, SAYS, UNJUDGED_WORD, type Break, type Owed, type Recorded } from "./press-kinds";
import { alertCallsIn } from "./press-failures";
import { pressRulesIn, type PressRules } from "./press-rules";
import { HOLE, actionKey, browserModules, budgetedIn, pageWriteSites, patternsFor, pendingIn, pressesIn, siteKey, writesIn, type PressReading, type Site } from "./page-writes";

/**
 * Every action a page calls has a budget (AFK-3676), read from the code
 * (`page-writes.ts`) and held against the areas' budgets, so a new action
 * arrives with one, and a budget for an action no page calls goes.
 *
 * `BY_HAND` names the actions a call site sends whose URL or method is
 * worked out at run time, by the site's file, method and URL's code. A site
 * missing from it fails here, and so does an entry no site matches any more.
 */
const BY_HAND: Record<string, string[]> = {
  // A click op on afk's own Settings sends the one call its write makes (AFK-10224, settings-call.ts).
  "src/components/ClickOpSettings.tsx ? request.path": [
    "PATCH /api/products/[id]/credentials/[credentialId]",
    "PATCH /api/clients/[id]/credentials/[credentialId]",
    "DELETE /api/products/[id]/credentials/[credentialId]",
    "DELETE /api/clients/[id]/credentials/[credentialId]",
    "PATCH /api/clients/[id]",
    "PATCH /api/accounts/[id]",
    "PATCH /api/cells/[id]",
    "POST /api/sessions/[id]/end",
  ],
  'src/components/AccountDialog.tsx POST mode.kind === "check" ? `${one}/check` : "/api/accounts/check"': ["POST /api/accounts/[id]/check", "POST /api/accounts/check"],
  // A stored account's own route; Add's never sends, since Add saves through POST /api/accounts.
  "src/components/AccountDialog.tsx PATCH one": ["PATCH /api/accounts/[id]"],
  // A product's and a client's Credentials card.
  "src/components/CredentialDialog.tsx ? one": [
    "POST /api/products/[id]/credentials",
    "PATCH /api/products/[id]/credentials/[credentialId]",
    "DELETE /api/products/[id]/credentials/[credentialId]",
    "POST /api/clients/[id]/credentials",
    "PATCH /api/clients/[id]/credentials/[credentialId]",
    "DELETE /api/clients/[id]/credentials/[credentialId]",
  ],
  // A session's own writes, through its page's writer at the session's scope (AFK-2771).
  "src/lib/session-client.ts ? `/api/sessions/${sessionId}/${route}`": [
    "POST /api/sessions/[id]/message",
    "POST /api/sessions/[id]/interrupt",
    "POST /api/sessions/[id]/model",
    "POST /api/sessions/[id]/answer",
    "POST /api/sessions/[id]/permission",
  ],
  // A session's owner (SessionPanel, ExplorationDetails) and a todo's (TodoDetail).
  "src/components/OwnerLine.tsx PATCH endpoint": ["PATCH /api/sessions/[id]/owner", "PATCH /api/todos/[id]/owner"],
  "src/components/PoolCard.tsx PUT poolUrl(level)": ["PUT /api/pools"],
  "src/components/RoleTab.tsx POST sessionId ? `/api/sessions/${encodeURIComponent(sessionId)}/end` : `/api/products/${pid}/sittings/end`": [
    "POST /api/sessions/[id]/end",
    "POST /api/products/[id]/sittings/end",
  ],
  // All clients' card and a client's.
  "src/components/SiemExportCard.tsx POST url": ["POST /api/siem-export", "POST /api/clients/[id]/siem-export"],
  // Won't do…, Can't do this… and Send as work….
  "src/components/ask-reasons.ts ? request.url": ["PATCH /api/todos/[id]", "POST /api/todos/[id]/send-back", "POST /api/todos/[id]/hand-back"],
  // Place, and taking one out of the order.
  "src/components/useTodoActions.ts ? `/api/todos/${encodeURIComponent(todo.id)}/place`": ["POST /api/todos/[id]/place", "DELETE /api/todos/[id]/place"],
};

/** The areas' tables, each `<area>.ts` beside its `<area>.test.ts`: their keys, read from the source. */
const AREAS = ["clients", "products", "roles", "sessions", "settings", "todos"];
const budgetsOf = (area: string) => budgetedIn(`${area}.ts`, readFileSync(path.join(__dirname, `${area}.ts`), "utf8"));
const actionOf = (key: string) => key.split("#")[0];

/** Every action a page calls, by the sites that send it. */
function pageActions(): { actions: Map<string, string[]>; unread: string[]; unmatched: string[]; staleHands: string[] } {
  const actions = new Map<string, string[]>();
  const add = (key: string, where: string) => actions.set(key, [...(actions.get(key) ?? []), where]);
  const unread: string[] = [];
  const unmatched: string[] = [];
  const handsUsed = new Set<string>();
  for (const site of pageWriteSites()) {
    const where = `${site.file}:${site.line}`;
    if (site.url === null) {
      const hand = BY_HAND[siteKey(site)];
      if (!hand) unread.push(`${where} ${siteKey(site)}`);
      else {
        handsUsed.add(siteKey(site));
        for (const key of hand) add(key, where);
      }
      continue;
    }
    const patterns = patternsFor(site.method, site.url);
    if (!patterns.length) unmatched.push(`${where} ${site.method} ${site.url.replaceAll(HOLE, "${…}")}`);
    for (const p of patterns) add(actionKey(site.method, p), where);
  }
  return { actions, unread, unmatched, staleHands: Object.keys(BY_HAND).filter((k) => !handsUsed.has(k)) };
}

describe("action budgets: every action a page calls has one (AFK-3676)", () => {
  const { actions, unread, unmatched, staleHands } = pageActions();

  it("reads every write the browser's bundle sends, or names it by hand", () => {
    expect(unread, "a write whose URL or method is worked out at run time: say in BY_HAND which actions it sends").toEqual([]);
    expect(staleHands, "BY_HAND names a call site that no longer sends a write this way").toEqual([]);
  });

  it("finds a manifest route for every write", () => {
    expect(unmatched, "a page sends a write route-manifest.ts has no route for").toEqual([]);
  });

  it("finds the page actions, and each area's budgets", () => {
    expect(actions.size).toBeGreaterThan(100);
    for (const area of AREAS) expect(budgetsOf(area).length, `${area}.ts budgets no action`).toBeGreaterThan(0);
  });

  it("names every action a page calls in one area's budgets, and nothing else", () => {
    const budgeted = new Map<string, string>();
    for (const area of AREAS) {
      for (const key of budgetsOf(area)) {
        const action = actionOf(key);
        const other = budgeted.get(action);
        expect(other === undefined || other === area, `${action} has budgets in both ${other} and ${area}`).toBe(true);
        budgeted.set(action, area);
      }
    }
    const missing = [...actions.keys()].filter((a) => !budgeted.has(a)).sort();
    expect(missing, "an action a page calls with no budget: add it to its area's table, measured at N, 2N and 3N").toEqual([]);
    const extra = [...budgeted.keys()].filter((a) => !actions.has(a)).sort();
    expect(extra, "a budget for an action no page calls").toEqual([]);
  });

});

describe("what counts as a page's write", () => {
  const read = (text: string) => writesIn("x.tsx", text).map((s) => [s.method, s.url?.replaceAll(HOLE, "*") ?? null]);

  it.each([
    ['useWrite("POST", "/api/a");', [["POST", "/api/a"]]],
    ['useWrite("PATCH", `/api/todos/${id}`);', [["PATCH", "/api/todos/*"]]],
    ['const base = `/api/p/${id}`; useWrite("POST", `${base}/accept`);', [["POST", "/api/p/*/accept"]]],
    ['mutate("/api/a");', [["POST", "/api/a"]]],
    ['mutate(`/api/a/${x}`, { method: "DELETE" });', [["DELETE", "/api/a/*"]]],
    ['fetch("/api/a", { method: "put" });', [["PUT", "/api/a"]]],
    ['fetch("/api/a");', []],
    ['fetch("/api/a", { method: "GET" });', []],
    ["mutate(url);", [["POST", null]]],
    ['mutate("/api/a", { method: verb });', [["?", null]]],
    ['useWrite(verb, "/api/a");', [["?", null]]],
    ['const send = writer("PATCH", `/api/todos/${id}`, todo.productId);', [["PATCH", "/api/todos/*"]]],
    ["writer(request.method, request.url, p);", [["?", null]]],
  ] as const)("%s", (text, sites) => {
    expect(read(text)).toEqual(sites);
  });

  it("reads an area's budgeted actions from its table's keys", () => {
    const table = 'export const A = { "POST /api/a": { arrange }, "PATCH /api/a/[id]#shape": { exempt: "browser", why }, "GET /api/b": {}, other: 1 };';
    expect(budgetedIn("a.ts", table)).toEqual(["POST /api/a", "PATCH /api/a/[id]#shape"]);
  });

  it("matches a hole to any segment, and a method to the routes that answer it", () => {
    const routes = { "/api/a/[id]": { POST: 1 }, "/api/a/b": { POST: 1, GET: 1 }, "/api/a/[id]/c": { DELETE: 1 } };
    expect(patternsFor("POST", `/api/a/${HOLE}`, routes)).toEqual(["/api/a/[id]", "/api/a/b"]);
    expect(patternsFor("POST", "/api/a/x", routes)).toEqual(["/api/a/[id]"]);
    expect(patternsFor("DELETE", `/api/a/${HOLE}/c?x=1`, routes)).toEqual(["/api/a/[id]/c"]);
    expect(patternsFor("PATCH", "/api/a/x", routes)).toEqual([]);
  });
});

/**
 * Every write a page sends shows a pending state at once and ends in words
 * (AFK-4644), as `pressesIn` reads its owner, the component or hook around
 * it. Each write is held on its own (AFK-11187): its owner draws a pending
 * state for it, or an entry here names it. A write is named by the action
 * it sends (`POST /api/todos/[id]/tick`), or by each action `BY_HAND` says
 * a hand-read site sends; a site whose holes leave several routes open by
 * its URL as read (`POST /api/sessions/${…}/${…}`); and a sender the owner
 * is handed (AFK-7907) by the name it is called by (`send`). Where the
 * reading can't see a write's pending state, three lists say why:
 *
 * - `PENDING_IN`: another component draws the pending state of the
 *   `writes` an entry names, sending through `calls`, the prop or helper
 *   the owner hands it, and is read for it here; or, with `why` alone, a
 *   state the reading can't follow. A sender or handler handed straight to
 *   a component as a prop (`send={give}`, `onSend={send}`) is followed
 *   there by the reading itself, so it needs no entry. A component handed
 *   a sender (`wordsOnly`) is judged for the pending state around its own
 *   calls of it, unless an entry here names it as a `by`, keyed on the
 *   owner that hands the sender on (AFK-8776).
 * - `NOT_A_PRESS`: writes nobody presses, sent on their own.
 * - `OWED_PENDING` and `OWED_WORDS`: what falls short today, by the todo
 *   that brings it up, a write keyed `file owner write` and an owner's
 *   words `file owner`. Each only shrinks: an entry that now passes fails
 *   here, and so does a list growing past its `OWED_CEILING`. A write added
 *   later passes, or is drawn by another, never put here.
 *
 * So an entry covers only the writes it names: a press added to an owner
 * already listed is read like any other (AFK-11187).
 */
type Covers = { writes: string[] } & ({ by: string; calls: string[] } | { why: string });
const PENDING_IN: Record<string, Covers[]> = {
  // A team's record's presses (AFK-14294) each hand their sender to useTeamWrite, which sets `saving` before it sends and draws its word on the press.
  "src/components/TeamDialogs.tsx usePatch": [{ why: "It hands its sender to useTeamWrite, whose `save` sets `saving` before it sends; the press reads Saving…, Tying… or Adding… until afk answers.", writes: ["PATCH /api/teams/[id]"] }],
  "src/components/TeamDialogs.tsx ChangeHolder": [{ why: "It hands its sender to useTeamWrite, whose `save` sets `saving` before it sends; the press reads Saving…, Tying… or Adding… until afk answers.", writes: ["PUT /api/teams/[id]/holder"] }],
  "src/components/TeamDialogs.tsx TieProduct": [{ why: "It hands its sender to useTeamWrite, whose `save` sets `saving` before it sends; the press reads Saving…, Tying… or Adding… until afk answers.", writes: ["POST /api/teams/[id]/products"] }],
  "src/components/TeamDialogs.tsx GiveSeat": [{ why: "It hands its sender to useTeamWrite, whose `save` sets `saving` before it sends; the press reads Giving… until afk answers (AFK-14304).", writes: ["POST /api/teams/[id]/guests"] }],
  "src/components/TeamRecord.tsx Record": [{ why: "Take the seat back hands its sender to useTeamWrite, whose `save` sets `saving` before it sends; the row's press reads Taking back… until afk answers (AFK-14304).", writes: ["DELETE /api/teams/[id]/guests"] }],
  "src/components/TeamRecord.tsx Notes": [{ why: "It hands its sender to useTeamWrite, whose `save` sets `saving` before it sends; the press reads Saving…, Tying… or Adding… until afk answers.", writes: ["POST /api/teams/[id]/notes"] }],
  // A team's Inbox item's presses (AFK-14296): its dialogs hand their senders to useTeamWrite or useSend, each setting its busy word before it sends.
  "src/components/TeamPane.tsx NextDialog": [{ why: "It hands its sender to useTeamWrite, whose `save` sets `saving` before it sends; the press reads Saving… until afk answers.", writes: ["PATCH /api/teams/[id]"] }],
  "src/components/TeamPane.tsx AssignDialog": [{ why: "It hands its sender to useTeamWrite, whose `save` sets `saving` before it sends; the press reads Saving… until afk answers.", writes: ["PUT /api/teams/[id]/holder"] }],
  // Publish's press (AFK-14937): a hook that hands its busy word back to the dialog.
  "src/components/ArtefactPublish.tsx usePublishPress": [{ why: "`go` sets `busy` before it sends, and PublishDialog draws it on the press it handed `go` to: Publishing…, Replacing… or Reading the page…, then Checking for secrets… until afk answers.", writes: ["POST /api/docs/[id]/publish"] }],
  // A proposed team's presses (AFK-14771): each sender goes to Presses' `press`, which sets `busy` before it sends.
  "src/components/NewTeamPane.tsx Presses": [{ why: "Each sender goes to `press`, which sets `busy` before it sends; Add the team reads Adding… and Don't add it Saving… until afk answers.", writes: ["POST /api/clients/[id]/teams", "POST /api/clients/[id]/team-proposals/[proposal]/decline"] }],
  "src/components/ConversationDialog.tsx FileConversationDialog": [{ why: "It hands its sender to useSend, whose `go` sets `busy` before it sends; File it reads Filing… until afk answers.", writes: ["POST /api/teams/[id]/conversations"] }],
  // Where a person stands on an Ask or a request (AFK-14300): each press hands its sender to useStatePress, which sets `saving` before it sends.
  "src/components/AskState.tsx usePersonState": [{ why: "It hands its sender to the state's presses, each of which sends through useStatePress, whose `press` sets `saving` before it sends.", writes: ["PATCH /api/todos/[id]"] }],
  "src/components/AskState.tsx StateControl": [{ why: "It hands its sender to useStatePress, whose `press` sets `saving` before it sends; the control reads Saving… until afk answers.", writes: ["send"] }],
  "src/components/AskStateBox.tsx BlockedBox": [{ why: "It hands its sender to useStatePress, whose `press` sets `saving` before it sends; Set back to On it reads Setting back… until afk answers.", writes: ["send"] }],
  "src/components/AskStateBox.tsx TeamBox": [{ why: "It hands its sender to BlockTeamDialog, which sends through useStatePress, whose `press` sets `saving` before it sends; Save reads Saving… until afk answers.", writes: ["send"] }],
  "src/components/AskStateBox.tsx BlockedOnYou": [{ why: "It hands its sender to useStatePress, whose `press` sets `saving` before it sends; Done my part reads Telling them… until afk answers.", writes: ["send"] }],
  "src/components/AskStateDialogs.tsx BlockPersonDialog": [{ why: "It hands its sender to useStatePress, whose `press` sets `saving` before it sends; Save reads Saving… until afk answers.", writes: ["send"] }],
  "src/components/AskStateDialogs.tsx BlockTeamDialog": [{ why: "It hands its sender to useStatePress, whose `press` sets `saving` before it sends; Save reads Saving… until afk answers.", writes: ["send"] }],
  "src/components/GuestPanes.tsx GuestAskSteps": [{ why: "Its state sender goes to StateControl, which hands it to useStatePress, whose `press` sets `saving` before it sends.", writes: ["PATCH /api/todos/[id]"] }],
  "src/components/RequestPresses.tsx useRequestPresses": [{ why: "Mark raised… and Record an answer… hand its senders to useSend, whose `go` sets `busy` before it sends; the press reads Marking… or Saving… until afk answers.", writes: ["POST /api/teams/[id]/raises", "POST /api/teams/[id]/answers"] }],
  // End, handed on only where the role's sender is (`onEnd={endSession ? end : undefined}`): the header reads Ending….
  "src/components/RoleTab.tsx RoleSessionView": [{ by: "src/components/SessionChrome.tsx SessionHeader", calls: ["onEnd"], writes: ["POST /api/sessions/[id]/end"] }],
  // End on a todo's card and a session's own page, handed on the same way (AFK-2771).
  "src/components/ActivitySession.tsx ActivitySession": [{ by: "src/components/SessionChrome.tsx SessionHeader", calls: ["onEnd"], writes: ["POST /api/sessions/[id]/end"] }],
  "src/components/SessionScreen.tsx SessionScreen": [{ by: "src/components/SessionChrome.tsx SessionHeader", calls: ["onEnd"], writes: ["POST /api/sessions/[id]/end"] }],
  // Drain is handed on only where the card has the sender: the row reads Draining….
  "src/components/MacsCard.tsx ReadMacs": [
    { by: "src/components/MacsCard.tsx MacRow", calls: ["onDrain"], writes: ["PATCH /api/macs/[id]"] },
    { why: "Add a Mac… hands its sender to AddMacDialog, which draws Loading… in place of the command while the POST is out (its own entry).", writes: ["POST /api/macs/join-codes"] },
  ],
  "src/components/AskPane.tsx pressDone": [{ by: "src/components/TodoDetail.tsx TodoDetailLoaded", calls: ["pressDone"], writes: ["PATCH /api/todos/[id]"] }],
  // A tick is handed to useTickPresses's `send` with the press, which draws it at once (AFK-11179, its own entry).
  "src/components/AskPane.tsx AskSteps": [{ why: "Each press hands the tick's sender to useTickPresses's `send`, which sets the press in `wanted` before it writes, so AskSteps draws it at once through `shown`.", writes: ["POST /api/todos/[id]/tick"] }],
  // A tick afk only records draws its result at once (AFK-11179): `send` sets the press in `wanted` before `write` sends it.
  "src/components/AskPane.tsx useTickPresses": [{ why: "Each press is set in `wanted` before its write and drawn at once through `shown`: AskSteps draws the check or the number, the count and the fold from it, and a refusal draws under the steps as an alert.", writes: ["sender"] }],
  // Each asks its writer at render for what it draws (AFK-2771), and each press sets its own word before it sends.
  "src/components/Explorations.tsx Explorations": [
    { why: "The picker and End ask its writer what to draw; Start sets `starting` (Starting…) before it sends, and End is handed to SessionHeader, which reads Ending….", writes: ["POST /api/explorations", "POST /api/sessions/[id]/end"] },
  ],
  "src/components/InboxStuckPane.tsx StuckActions": [
    { why: "Its writer is asked at render for what the card draws; Revive, End it and Let it go set `busy` (Reviving…, Ending…, Letting go…) before each sends.", writes: ["DELETE /api/todos/[id]/activity", "POST /api/sessions/${…}/${…}"] },
  ],
  "src/components/Screens.tsx useView": [
    { why: "Take control and Hand back set `busy`, and Rotate sets `rotating`, before each hands its sender to setControl or rotateScreen.", writes: ["POST /api/sessions/[id]/screens/control", "POST /api/sessions/[id]/screens/rotate"] },
  ],
  // Upkeep's Lift N stops hands its sender to liftStops, which marks each todo Lifting the stop… (AFK-2771).
  "src/components/PlanUpkeep.tsx useUpkeepStops": [{ by: "src/components/useTodoActions.ts liftStops", calls: ["send"], writes: ["POST /api/todos/bulk"] }],
  // Its writes go through `sender(...)`, a sender worked out at the press, which the reading can't follow.
  "src/lib/session-client.ts useLiveSession": [
    {
      why: "Stop and Compact set `stopping` and `compactAsked` (Stopping…, Compacting…) before each sends (AFK-5923), and the model and effort pickers show the pick at once; a question's, a Decline's and a permission's answer lock in their cards.",
      writes: ["POST /api/sessions/[id]/message", "POST /api/sessions/[id]/interrupt", "POST /api/sessions/[id]/model", "POST /api/sessions/[id]/answer", "POST /api/sessions/[id]/permission", "post"],
    },
  ],
  "src/components/AuditView.tsx useRecordAsk": [{ why: "It marks the builds read `asking`, which AuditView draws as the line under the header while the ask is out.", writes: ["POST /api/audit/changes"] }],
  "src/components/MacsCard.tsx AddMacDialog": [{ why: "It asks for a join code as it opens, and draws Loading… in place of the command while the POST is out (AFK-8776).", writes: ["send"] }],
  // Take control, Hand back and Rotate set `busy` or `rotating` before useView calls them (AFK-8776).
  "src/lib/screens-client.ts setControl": [{ by: "src/components/Screens.tsx useView", calls: ["setControl"], writes: ["send"] }],
  "src/lib/screens-client.ts rotateScreen": [{ by: "src/components/Screens.tsx useView", calls: ["rotateScreen"], writes: ["send"] }],
  "src/components/Stage.tsx Stage": [{ why: "Moving to a slide hands its sender to useSlideMove, which moves the stage at the press through useRecordedPress's `shown` (AFK-11245); the write only tells the sitting where the person steering is.", writes: ["POST /api/products/[id]/sittings/place"] }],
  "src/components/Stage.tsx useSlideMove": [{ why: "It hands each move to useRecordedPress's `press`, which draws it at once through `shown` (AFK-11245).", writes: ["place"] }],
  // Each stepper afk only records hands its press to useRecordedPress, which draws it at once through `shown` (AFK-11245).
  "src/components/CapStepper.tsx CapStepper": [{ why: "Each press goes to useRecordedPress's `press`, which draws the new ceiling at once through `shown`.", writes: ["PATCH /api/cells/[id]"] }],
  "src/components/CellsCard.tsx CellShares": [{ why: "ShareRow hands each press to useRecordedPress's `press`, which draws the new weight at once through `shown`.", writes: ["PUT /api/cells/[id]/shares"] }],
  "src/components/CellsCard.tsx AccountShares": [{ why: "Share with a client sets `sharing` (Sharing…) before it sends; ShareRow hands each weight's press to useRecordedPress, which draws it at once through `shown`.", writes: ["PUT /api/accounts/shares"] }],
  "src/components/PassCards.tsx ScheduleSteppers": [{ why: "Each stepper hands its press to its own useRecordedPress's `press`, which draws the new figure at once through `shown`.", writes: ["PATCH /api/products/[id]"] }],
  "src/components/ProductSettings.tsx SpendCeilingCard": [{ why: "Each press goes to useRecordedPress's `press`, which draws the new ceiling at once through `shown`.", writes: ["PATCH /api/products/[id]/spend-ceiling"] }],
  "src/components/TranscriptReviewCard.tsx SampleStepper": [{ why: "Each press goes to useRecordedPress's `press`, which draws the new sample at once through `shown`.", writes: ["PATCH /api/products/[id]/transcript-review"] }],
  "src/components/TerminalDrawer.tsx TerminalDrawerProvider": [
    { why: "A tab opens at the press as `opening`, with its step, until the shell is the server's (AFK-4624); closing one takes the tab away at once.", writes: ["POST /api/terminal", "DELETE /api/terminal/[id]"] },
  ],
  "src/components/ask-reasons.ts sendAskReason": [
    { by: "src/components/AskReasonForm.tsx useAskReason", calls: ["sendAskReason"], writes: ["PATCH /api/todos/[id]", "POST /api/todos/[id]/send-back", "POST /api/todos/[id]/hand-back"] },
  ],
  "src/components/useTodoActions.ts markReady": [
    { by: "src/components/PlaceButton.tsx PlaceButton", calls: ["onReady"], writes: ["POST /api/todos/[id]/place", "DELETE /api/todos/[id]/place"] },
  ],
  "src/components/useTodoActions.ts iceRow": [{ by: "src/components/useTodoActions.ts useTodoActions", calls: ["iceRow"], writes: ["POST /api/todos/[id]/place"] }],
  // Every act but Start marks the todo in todo-press's store, which the reading sees; Start is held by the press that starts it, which says Starting….
  "src/components/useTodoActions.ts useTodoActions": [
    { by: "src/components/TodoDetail.tsx TodoDetailLoaded", calls: ["startSession"], writes: ["POST /api/todos/[id]/sessions"] },
    { by: "src/components/PlanPieces.tsx TodoItems", calls: ["startSession"], writes: ["POST /api/todos/[id]/sessions"] },
  ],
};
const NOT_A_PRESS: Record<string, { writes: string[]; why: string }> = {
  "src/components/BrowserErrorRecorder.tsx reportBrowserError": { writes: ["POST /api/browser-errors"], why: "It records a page's own error, unseen." },
  "src/components/usePageWaits.ts send": { writes: ["POST /api/page-waits"], why: "It records how long the page kept its reader waiting, unseen." },
  "src/components/UsageRecorder.tsx send": { writes: ["POST /api/usage"], why: "It records what was pressed, unseen." },
  "src/components/InboxView.tsx useMarkSeen": { writes: ["POST /api/inbox/seen"], why: "It marks the Inbox seen as it is read." },
  "src/components/InboxView.tsx useMarkOpened": { writes: ["POST /api/inbox/opened"], why: "It marks an item opened as it is read." },
  "src/components/TerminalView.tsx TerminalView": { writes: ["POST /api/terminal/ticket"], why: "It asks a ticket for each socket a terminal opens, and again on each reconnect." },
  "src/lib/cloud-warm.ts warm": { writes: ["POST /api/terminal"], why: "It warms the person's terminal before anyone presses (AFK-4617)." },
  "src/lib/live-client.ts open": { writes: ["POST /api/terminal/ticket"], why: "It asks a ticket for the live channel as a page opens it." },
  "src/lib/screens-client.ts openScreenSocket": { writes: ["POST /api/terminal/ticket"], why: "It asks a ticket for a screen's socket as the screen is shown." },
};
/** Owners still showing a bare status: none since AFK-4706 put every press's failure in `failureLine`'s words. */
const OWED_WORDS: Record<string, string> = {};
/** Writes still sent with no pending state, by `file owner write`: none since AFK-10591 gave every press that only locked itself its act's word. */
const OWED_PENDING: Record<string, string> = {};
const OWED_CEILING = { words: 0, pending: 0 };

/** The senders themselves, judged only for their words: their pending state is their callers'. */
const SENDER_FILES = new Set(["src/components/useWrite.ts", "src/lib/client-data.ts"]);

/** A write's names, as an entry names it. */
function writeNames(w: { site: Site } | { handed: string }, routes?: Parameters<typeof patternsFor>[2]): string[] {
  if (!("site" in w)) return [w.handed];
  const s = w.site;
  if (s.url === null) return BY_HAND[siteKey(s)] ?? [siteKey(s)];
  const patterns = patternsFor(s.method, s.url, routes);
  return patterns.length === 1 ? [actionKey(s.method, patterns[0])] : [`${s.method} ${s.url.replaceAll(HOLE, "${…}")}`];
}

type PressFinding = { unshown: string[]; bare: string[] };

/** An owner's writes with no pending state of its own drawn, and its bare statuses. */
function findingOf(file: string, r: PressReading, drawing: Set<string>, routes?: Parameters<typeof patternsFor>[2]): PressFinding {
  const judged = !(r.wordsOnly && drawing.has(`${file} ${r.owner}`)) && !SENDER_FILES.has(file);
  const unshown = judged ? [...new Set(r.writes.filter((w) => !w.shown).flatMap((w) => writeNames(w, routes)))] : [];
  return { unshown, bare: r.bare };
}

/** Each owner an entry names as its `by`: it draws the pending state of the sender its caller hands it. */
const drawingIn = (pending: Record<string, Covers[]>) => new Set(Object.values(pending).flatMap((e) => e.flatMap((d) => ("by" in d ? [d.by] : []))));

/** Each owner of a page's write, by `file owner`, with what it falls short in. */
function pressFindings(): Map<string, PressFinding> {
  const drawing = drawingIn(PENDING_IN);
  const out = new Map<string, PressFinding>();
  for (const file of browserModules()) {
    for (const r of pressesIn(file, readFileSync(path.join(ROOT, file), "utf8"))) out.set(`${file} ${r.owner}`, findingOf(file, r, drawing));
  }
  return out;
}

/** The writes an owner's entries name, in PENDING_IN and NOT_A_PRESS. */
const namedFor = (key: string, pending: Record<string, Covers[]>, notAPress: Record<string, { writes: string[] }>) =>
  new Set([...(pending[key] ?? []).flatMap((c) => c.writes), ...(notAPress[key]?.writes ?? [])]);

/** Each write with no pending state drawn that no entry names and nothing owes, as `file owner: write`. */
function unnamedWrites(findings: Map<string, PressFinding>, pending = PENDING_IN, notAPress = NOT_A_PRESS, owed = OWED_PENDING): string[] {
  return [...findings].flatMap(([key, f]) => {
    const named = namedFor(key, pending, notAPress);
    return f.unshown.filter((w) => !named.has(w) && !(`${key} ${w}` in owed)).map((w) => `${key}: ${w}`);
  });
}

/** Each write an entry names that its owner doesn't send, or draws a pending state for itself. */
function staleCovers(findings: Map<string, PressFinding>, pending = PENDING_IN, notAPress = NOT_A_PRESS): string[] {
  return [...Object.entries(pending).flatMap(([key, e]) => e.map((c) => [key, c.writes] as const)), ...Object.entries(notAPress).map(([key, e]) => [key, e.writes] as const)].flatMap(
    ([key, writes]) => (writes.length ? writes.filter((w) => !findings.get(key)?.unshown.includes(w)).map((w) => `${key}: ${w}`) : [`${key}: names no write`]),
  );
}

describe("every write a page sends shows a pending state and ends in words (AFK-4644)", () => {
  const findings = pressFindings();

  it("finds the owners of the pages' writes", () => {
    expect(findings.size).toBeGreaterThan(80);
  });

  it("holds every write to a pending state its owner draws, or an entry that names it (AFK-11187)", () => {
    expect(unnamedWrites(findings), "a write with no pending state drawn: draw one (busy, Saving…), or name it in the owner's PENDING_IN entry with who draws it").toEqual([]);
  });

  it("holds every owner to failure words, never a bare status", () => {
    const short = [...findings].filter(([key, f]) => f.bare.length && !(key in OWED_WORDS)).map(([key, f]) => `${key}: ${f.bare.map((b) => `a bare status: ${b}`).join("; ")}`);
    expect(short, "a failure read as a bare status: word it (failureLine, or afk's own { error })").toEqual([]);
  });

  it("reads the pending state each PENDING_IN entry names, in the component that draws it", () => {
    for (const key of [...Object.keys(PENDING_IN), ...Object.keys(NOT_A_PRESS)]) expect(findings.has(key), `${key} is named, and sends no write`).toBe(true);
    expect(staleCovers(findings), "an entry names a write its owner doesn't send, or draws a pending state for itself: take it out").toEqual([]);
    for (const [key, entry] of Object.entries(PENDING_IN)) {
      for (const c of entry) {
        if ("why" in c) {
          expect(c.why.length, `${key} says why`).toBeGreaterThan(20);
          continue;
        }
        const [file, owner] = c.by.split(" ");
        expect(pendingIn(file, readFileSync(path.join(ROOT, file), "utf8"), owner, c.calls), `${c.by} draws no pending state around ${c.calls.join(", ")}`).not.toBeNull();
      }
    }
  });

  it("only shrinks what it owes", () => {
    const owesWrite = (key: string) => {
      const at = [...findings.keys()].find((k) => key.startsWith(`${k} `));
      const write = at ? key.slice(at.length + 1) : "";
      return !!at && findings.get(at)!.unshown.includes(write) && !namedFor(at, PENDING_IN, NOT_A_PRESS).has(write);
    };
    const met = [...Object.keys(OWED_PENDING).filter((key) => !owesWrite(key)), ...Object.keys(OWED_WORDS).filter((key) => !findings.get(key)?.bare.length)];
    expect(met, "an OWED list names a write or an owner that now passes, or sends no write: take it out, and lower its OWED_CEILING").toEqual([]);
    expect(Object.keys(OWED_PENDING).length, "OWED_PENDING only shrinks").toBeLessThanOrEqual(OWED_CEILING.pending);
    expect(Object.keys(OWED_WORDS).length, "OWED_WORDS only shrinks").toBeLessThanOrEqual(OWED_CEILING.words);
    for (const [key, ref] of Object.entries({ ...OWED_PENDING, ...OWED_WORDS })) expect(ref, `${key} names the todo that brings it up`).toMatch(/^AFK-\d+$/);
  });
});

describe("what counts as a press's pending state and words", () => {
  const read = (text: string) => pressesIn("x.tsx", text).map((r) => [r.owner, r.pending, r.bare.length]);

  it.each([
    ["a busy state set before the write and drawn", 'function A() { const [busy, setBusy] = useState(false); async function go() { setBusy(true); await mutate("/api/a"); setBusy(false); } return <button disabled={busy} onClick={go}>{busy ? "Saving…" : "Save"}</button>; }', [["A", "busy", 0]]],
    ["no pending state at all", 'function A() { async function go() { await mutate("/api/a"); } return <button onClick={go}>Save</button>; }', [["A", null, 0]]],
    ["a busy state declared but never drawn", 'function A() { const [busy, setBusy] = useState(false); async function go() { setBusy(true); await mutate("/api/a"); } return <button onClick={go}>Save</button>; }', [["A", null, 0]]],
    ["a busy state that only locks the press (AFK-9850)", 'function A() { const [busy, setBusy] = useState(false); async function go() { setBusy(true); await mutate("/api/a"); setBusy(false); } return <button disabled={busy} onClick={go}>Save</button>; }', [["A", null, 0]]],
    ["a busy state locking the press only through a const (AFK-9850)", 'function A({ ready }) { const [busy, setBusy] = useState(false); const locked = busy || !ready; async function go() { setBusy(true); await mutate("/api/a"); } return <button aria-disabled={locked} onClick={go}>Save</button>; }', [["A", null, 0]]],
    ["a busy state that locks the press and turns its label (AFK-9850)", 'function A() { const [busy, setBusy] = useState(false); async function go() { setBusy(true); await mutate("/api/a"); } return <button disabled={busy} focusableWhenDisabled onClick={go}>{busy ? "Saving…" : "Save"}</button>; }', [["A", "busy", 0]]],
    ["a busy state that only locks a switch read-only (AFK-10591)", 'function A() { const [busy, setBusy] = useState(false); async function flip(on) { setBusy(true); await mutate("/api/a", { body: { on } }); setBusy(false); } return <Switch readOnly={busy} onCheckedChange={flip} />; }', [["A", null, 0]]],
    ["a busy state that locks a switch read-only and draws a word beside it (AFK-10591)", 'function A() { const [busy, setBusy] = useState(false); async function flip(on) { setBusy(true); await mutate("/api/a", { body: { on } }); setBusy(false); } return <><Switch readOnly={busy} onCheckedChange={flip} />{busy && <span role="status">Saving…</span>}</>; }', [["A", "busy", 0]]],
    ["a busy state that locks the press and draws a word beside it (AFK-9850)", 'function A() { const [busy, setBusy] = useState(false); async function go() { setBusy(true); await mutate("/api/a"); } return <><button disabled={busy} onClick={go}>Save</button>{busy && <span role="status">Saving…</span>}</>; }', [["A", "busy", 0]]],
    ["a busy state drawn but set only after the write", 'function A() { const [busy, setBusy] = useState(false); async function go() { await mutate("/api/a"); setBusy(true); } return <button disabled={busy} onClick={go}>Save</button>; }', [["A", null, 0]]],
    ["an optimistic value drawn through a const", 'function A({ saved }) { const [pending, setPending] = useState(null); const shown = pending ?? saved; async function go(n) { setPending(n); await mutate("/api/a"); } return <span onClick={() => go(1)}>{shown}</span>; }', [["A", "pending", 0]]],
    ["a state set to the act's word", 'function A() { const [state, setState] = useState("off"); async function go() { setState("busy"); await fetch("/api/a", { method: "POST" }); } return <span>{state}</span>; }', [["A", "state", 0]]],
    ["a useWrite sender called in a handler", 'function A() { const send = useWrite("POST", "/api/a"); const [sending, setSending] = useState(false); async function go() { setSending(true); await send?.(); } return <b>{sending && "Sending…"}</b>; }', [["A", "sending", 0]]],
    ["a hook returning its pending state", 'function useA() { const [busy, setBusy] = useState(false); async function go() { setBusy(true); await mutate("/api/a"); } return { busy, go }; }', [["useA", "busy", 0]]],
    ["a failure that shows a bare status", 'function A() { const [busy, setBusy] = useState(false); async function go() { setBusy(true); const res = await mutate("/api/a"); if (!res.ok) alert(`failed (${res.status})`); } return <b>{busy}</b>; }', [["A", "busy", 1]]],
    ["a failure that falls back to a status", 'function A() { const [busy, setBusy] = useState(false); async function go() { setBusy(true); const res = await mutate("/api/a"); alert(res.data.error ?? res.status); } return <b>{busy}</b>; }', [["A", "busy", 1]]],
    ["a field named for the act, marked true in a copy handed to a parameter and drawn", 'function A({ row, onChange }) { async function go() { onChange({ ...row, checking: true }); await mutate("/api/a"); } return <b>{row.checking && "Checking…"}</b>; }', [["A", "checking", 0]]],
    ["a field so named, written before the copy", 'function A({ row, onChange }) { async function go() { onChange({ checking: true, ...row }); await mutate("/api/a"); } return <b>{row.checking && "Checking…"}</b>; }', [["A", null, 0]]],
    ["a field so named, set to false", 'function A({ row, onChange }) { async function go() { onChange({ ...row, checking: false }); await mutate("/api/a"); } return <b>{row.checking && "Checking…"}</b>; }', [["A", null, 0]]],
    ["a field so named, drawn off another object", 'function A({ row, other, onChange }) { async function go() { onChange({ ...row, checking: true }); await mutate("/api/a"); } return <b>{other.checking && "Checking…"}</b>; }', [["A", null, 0]]],
    ["a field so named, handed to a function that is no parameter", 'function A({ row }) { const update = (r) => r; async function go() { update({ ...row, checking: true }); await mutate("/api/a"); } return <b>{row.checking && "Checking…"}</b>; }', [["A", null, 0]]],
    ["a field so named, marked after the write", 'function A({ row, onChange }) { async function go() { await mutate("/api/a"); onChange({ ...row, checking: true }); } return <b>{row.checking && "Checking…"}</b>; }', [["A", null, 0]]],
    ["a status compared, never shown", 'function A() { const [busy, setBusy] = useState(false); async function go() { setBusy(true); const res = await mutate("/api/a"); if (res.status === 409) alert("taken"); } return <b>{busy}</b>; }', [["A", "busy", 0]]],
  ] as const)("%s", (_, text, readings) => {
    expect(read(text)).toEqual(readings);
  });

  it("follows a handler handed to a component as its prop", () => {
    const sheet = 'function Sheet({ onSend }) { const [sending, setSending] = useState(false); async function go() { setSending(true); await onSend(); } return <b>{sending && "Sending…"}</b>; }';
    const bare = 'function Sheet({ onSend }) { return <b onClick={() => onSend()} />; }';
    const owner = 'function A() { async function send() { await mutate("/api/a"); } return <><Sheet onSend={send} /><Sheet onSend={() => send()} /></>; }';
    expect(read(`${sheet} ${owner}`)).toEqual([["A", "sending", 0]]);
    expect(read(`${bare} ${owner}`)).toEqual([["A", null, 0]]);
  });

  // A sender handed in (AFK-7907) is read for its words wherever its type says it is one.
  const bareFailure = 'const res = await send(); if (!res.ok) alert(`failed (${res.status})`);';
  it.each([
    ["a destructured prop typed inline", `function D({ send }: { send: Sender }) { async function go() { ${bareFailure} } return <b onClick={go} />; }`, [["D", 1, true]]],
    ["a prop typed Sender | null, optional", `function D({ send }: { send?: (Sender | null) }) { async function go() { ${bareFailure.replace("send()", "send!()")} } return <b onClick={go} />; }`, [["D", 1, true]]],
    ["a props type declared in the module", `type Props = { send: Sender; title: string }; function D({ send, title }: Props) { async function go() { ${bareFailure} } return <b onClick={go}>{title}</b>; }`, [["D", 1, true]]],
    ["a props interface declared in the module", `interface Props { send: Sender } function D(props: Props) { async function go() { const res = await props.send(); if (!res.ok) alert(\`failed (\${res.status})\`); } return <b onClick={go} />; }`, [["D", 1, true]]],
    ["an alias of Sender", `type Send = Sender | null; function D({ send }: { send: Send }) { async function go() { ${bareFailure.replace("send()", "send!()")} } return <b onClick={go} />; }`, [["D", 1, true]]],
    ["a sender nested in an optional member", `function D({ install }: { install?: { send: Sender | null } | null }) { async function go() { const res = await install!.send!(); if (!res.ok) alert(\`failed (\${res.status})\`); } return <b onClick={go} />; }`, [["D", 1, true]]],
    ["useWrite's return type", `function D({ connect }: { connect: ReturnType<typeof useWrite> }) { async function go() { const res = await connect!(); if (!res.ok) alert(\`failed (\${res.status})\`); } return <b onClick={go} />; }`, [["D", 1, true]]],
    ["a sender renamed as it is taken", `function D({ send: post }: { send: Sender }) { async function go() { ${bareFailure.replace("send()", "post()")} } return <b onClick={go} />; }`, [["D", 1, true]]],
    ["a plain function's sender argument", `async function lift(send: Sender, refs: string[]) { ${bareFailure} }`, [["lift", 1, true]]],
    ["a sender handed in whose failure is worded", 'function D({ send }: { send: Sender }) { async function go() { const res = await send(); if (!res.ok) alert(res.line); } return <b onClick={go} />; }', [["D", 0, true]]],
    ["a component handed no sender", `function D({ onSave }: { onSave: () => Promise<Sent<unknown>> }) { async function go() { const res = await onSave(); if (!res.ok) alert(\`failed (\${res.status})\`); } return <b onClick={go} />; }`, []],
    ["a writer of its own beside a sender handed in", `function D({ send }: { send: Sender }) { const save = useWrite("POST", "/api/a"); async function go() { ${bareFailure} await save!(); } return <b onClick={go} />; }`, [["D", 1, false]]],
  ] as const)("reads a sender handed in for its words: %s", (_, text, readings) => {
    expect(pressesIn("x.tsx", text).map((r) => [r.owner, r.bare.length, r.wordsOnly ?? false])).toEqual(readings);
  });

  it("finds a write an entry doesn't name, in an owner it names (AFK-11187)", () => {
    const sheet = 'function Sheet({ send }) { const [sending, setSending] = useState(false); async function go() { setSending(true); await send(); } return <b onClick={go}>{sending ? "Sending…" : "Send"}</b>; }';
    // Save is handed to the sheet where the reading can't follow it; Remove only locks while its write is out.
    const owner =
      'function A() { const save = useWrite("POST", "/api/a"); const drop = useWrite("DELETE", "/api/a"); const [busy, setBusy] = useState(false); const sheet = useSheet(Sheet, save); async function remove() { setBusy(true); await drop(); setBusy(false); } return <>{sheet}<button disabled={busy} onClick={remove}>Remove</button></>; }';
    const text = `${sheet} ${owner}`;
    const routes = { "/api/a": { POST: 1, DELETE: 1 } };
    const entry: Record<string, Covers[]> = { "x.tsx A": [{ by: "x.tsx Sheet", calls: ["send"], writes: ["POST /api/a"] }] };
    const findings = new Map(pressesIn("x.tsx", text).map((r) => [`x.tsx ${r.owner}`, findingOf("x.tsx", r, drawingIn(entry), routes)] as const));
    expect(pendingIn("x.tsx", text, "Sheet", ["send"])).toBe("sending");
    expect(findings.get("x.tsx A")?.unshown).toEqual(["POST /api/a", "DELETE /api/a"]);
    expect(unnamedWrites(findings, entry, {}, {})).toEqual(["x.tsx A: DELETE /api/a"]);
    // Named too, it passes; owed, it passes until it is met.
    expect(unnamedWrites(findings, { "x.tsx A": [{ ...entry["x.tsx A"][0], writes: ["POST /api/a", "DELETE /api/a"] }] }, {}, {})).toEqual([]);
    expect(unnamedWrites(findings, entry, {}, { "x.tsx A DELETE /api/a": "AFK-1" })).toEqual([]);
    // An entry naming a write its owner doesn't send, or names no write, is stale.
    expect(staleCovers(findings, { "x.tsx A": [{ why: "x".repeat(30), writes: ["PATCH /api/a"] }] }, { "x.tsx A": { writes: [], why: "y" } })).toEqual(["x.tsx A: PATCH /api/a", "x.tsx A: names no write"]);
  });

  it("reads a pending state around a prop another component is handed", () => {
    const text = 'function Row({ onEnd }) { const [ending, setEnding] = useState(false); async function run() { setEnding(true); await onEnd(); } return <button disabled={ending}>{ending ? "Ending…" : "End"}</button>; }';
    expect(pendingIn("x.tsx", text, "Row", ["onEnd"])).toBe("ending");
    expect(pendingIn("x.tsx", text, "Row", ["onStop"])).toBeNull();
  });
});

/** Each write on its own (AFK-11187): what `pressesIn` reads of each write an owner sends. */
describe("what counts as each write an owner sends", () => {
  const writesOf = (text: string) => pressesIn("x.tsx", text).flatMap((r) => r.writes.map((w) => [r.owner, "site" in w ? `${w.site.method} ${w.site.url}` : w.handed, w.shown]));
  it.each([
    [
      "a sender handed to a component that draws its pending state",
      'function Dialog({ send }) { const [saving, setSaving] = useState(false); async function go() { setSaving(true); await send(); } return <b onClick={go}>{saving ? "Saving…" : "Save"}</b>; } function A() { const save = useWrite("POST", "/api/a"); return <Dialog send={save} />; }',
      [["A", "POST /api/a", true]],
    ],
    [
      "a sender handed to a component that only locks",
      'function Dialog({ send }) { const [saving, setSaving] = useState(false); async function go() { setSaving(true); await send(); } return <b aria-disabled={saving} onClick={go}>Save</b>; } function A() { const save = useWrite("POST", "/api/a"); return <Dialog send={save} />; }',
      [["A", "POST /api/a", false]],
    ],
    [
      "a sender handed on only where it may send",
      'function Dialog({ send }) { const [saving, setSaving] = useState(false); async function go() { setSaving(true); await send(); } return <b onClick={go}>{saving && "Saving…"}</b>; } function A({ open }) { const save = useWrite("POST", "/api/a"); return <>{open && save && <Dialog send={open ? save : null} />}</>; }',
      [["A", "POST /api/a", true]],
    ],
    [
      "a prop renamed as it is taken",
      'function Dialog({ give: post }) { const [giving, setGiving] = useState(false); async function give() { setGiving(true); await post(); } return <b onClick={give}>{giving && "Giving…"}</b>; } function A() { const save = useWrite("POST", "/api/a"); return <Dialog give={save} />; }',
      [["A", "POST /api/a", true]],
    ],
    [
      "a sender called through a name standing for it",
      'function A({ adding }) { const create = useWrite("POST", "/api/a"); const patch = useWrite("PATCH", "/api/a"); const [saving, setSaving] = useState(false); async function save() { const send = adding ? create : patch; setSaving(true); await send(); } return <b onClick={save}>{saving && "Saving…"}</b>; }',
      [["A", "POST /api/a", true], ["A", "PATCH /api/a", true]],
    ],
    [
      "two presses each naming their sender send, one with no pending state",
      'function useA() { const writer = useWriter(); const [busy, setBusy] = useState(false); return { busy, async close() { const send = writer("PATCH", "/api/a"); setBusy(true); await send(); }, async start() { const send = writer("POST", "/api/b"); await send(); } }; }',
      [["useA", "PATCH /api/a", true], ["useA", "POST /api/b", false]],
    ],
    ["a writer asked only whether the person may send", 'function A() { const writer = useWriter(); const steers = writer("POST", "/api/a") !== null; return <b>{steers && "Accept"}</b>; }', []],
    ["a sender neither called nor handed to a component", 'function A() { const save = useWrite("POST", "/api/a"); useLater(save); return <b />; }', [["A", "POST /api/a", false]]],
  ] as const)("reads each write: %s", (_, text, writes) => {
    expect(writesOf(text)).toEqual(writes);
  });
});

/**
 * Every press a page sends is of one of two kinds (AFK-11244), each held to
 * its rule in the UX standard under *Nothing a person starts waits in
 * silence*, as `press-rules.ts` reads it. A press is named as a write is
 * above, `file owner write`, so one action in an owner is one press with one
 * kind; `press-kinds.ts` lists each under one rule or the other.
 *
 * - `RECORDED`: *A press afk only records draws its result at once*. Each
 *   says why afk only records it, and is held to a result drawn before its
 *   write, no lock on its own control while the write is out, no
 *   `errorAlert`, and a failure drawn as `role="alert"`. Where another
 *   component draws the result, `drawnBy` says where.
 * - `SAYS`: *A press says what it is doing until afk answers*, held to a
 *   pending state it draws (above), no `errorAlert`, a failure drawn as
 *   `role="alert"`, and a word that stays until the region shows the
 *   result (AFK-11750). Where the reading finds no pending state in the
 *   press's own code to judge, `UNJUDGED_WORD` says why.
 *
 * What a listed press breaks today is owed, by the todo that brings it up,
 * in `OWED_RECORDED` or `OWED_SAYS`, with each break the reading finds; a
 * call of the browser's `alert()` in a component in `OWED_ALERTS`. Each
 * only shrinks: an entry the reading no longer bears out fails, and so does
 * a list past its ceiling. A `PressRead` is what the reading shows of a
 * press, across every site that sends it, and the lines it is sent from.
 */
type PressRead = { result: boolean; lock: boolean; errorAlert: boolean; unroled: boolean; word: boolean; judged: boolean; lines: number[] };

type Kinds = { recorded: Record<string, Recorded>; says: readonly string[] };

/** Each press in a module's readings, by `file owner write`, a write nobody presses left out. */
function readsOf(file: string, rules: PressRules[], routes?: Parameters<typeof patternsFor>[2]): Map<string, PressRead> {
  const out = new Map<string, PressRead>();
  for (const r of rules) {
    const names = writeNames(r.write, routes).filter((name) => !NOT_A_PRESS[`${file} ${r.owner}`]?.writes.includes(name));
    for (const name of names) out.set(`${file} ${r.owner} ${name}`, joined(out.get(`${file} ${r.owner} ${name}`), r));
  }
  return out;
}

/** A press's reading with one more site's: it breaks where any of them does. */
function joined(was: PressRead | undefined, r: PressRules): PressRead {
  const w = was ?? { result: true, lock: false, errorAlert: false, unroled: false, word: false, judged: false, lines: [] };
  const lines = "site" in r.write ? [r.write.site.line] : [];
  return { result: w.result && r.result !== null, ...brokenBy(w, r), judged: w.judged || r.pending.length > 0, lines: [...w.lines, ...lines] };
}

/** What a press's reading breaks with one more site's: each break any of them shows. */
function brokenBy(w: PressRead, r: PressRules): Pick<PressRead, "lock" | "errorAlert" | "unroled" | "word"> {
  return { lock: w.lock || r.locks.length > 0, errorAlert: w.errorAlert || r.errorAlert.length > 0, unroled: w.unroled || r.unroled.length > 0, word: w.word || r.early.length > 0 };
}

/** Every press the pages send, read against the two press rules. */
function pressReads(): Map<string, PressRead> {
  const files = browserModules().filter((f) => !SENDER_FILES.has(f));
  return new Map(files.flatMap((file) => [...readsOf(file, pressRulesIn(file, readFileSync(path.join(ROOT, file), "utf8")))]));
}

const where = (key: string, r: PressRead | undefined) => `${key.split(" ")[0]}${r?.lines.length ? `:${r.lines.join(",")}` : ""} (${key})`;

/** A press's breaks of its own kind's rule. */
function breaksOf(r: PressRead, recorded: Recorded | undefined): Break[] {
  const all: [Break, boolean][] = [
    ["result", !!recorded && !r.result && !recorded.drawnBy],
    ["lock", !!recorded && r.lock],
    ["errorAlert", r.errorAlert],
    ["unroled", r.unroled],
    ["word", !recorded && r.word],
  ];
  return all.filter(([, broken]) => broken).map(([b]) => b);
}

const BOTH_RULES = "list it under *A press afk only records draws its result at once* (RECORDED, with why) or *A press says what it is doing until afk answers* (SAYS) in press-kinds.ts";

/** Each press listed under neither rule or both, and each listed key no press has. */
function kindFindings(reads: Map<string, PressRead>, { recorded, says }: Kinds): string[] {
  const inSays = new Set(says);
  const unlisted = [...reads].filter(([key]) => !(key in recorded) && !inSays.has(key)).map(([key, r]) => `${where(key, r)}: in neither list: ${BOTH_RULES}`);
  const both = [...inSays].filter((key) => key in recorded).map((key) => `${key}: listed under both rules`);
  const stale = [...Object.keys(recorded), ...inSays].filter((key) => !reads.has(key)).map((key) => `${key}: listed, and no page sends it`);
  return [...unlisted, ...both, ...stale];
}

/** Each press breaking its rule that its kind's owed list doesn't name with those breaks, and each owed entry the reading doesn't bear out. */
function owedFindings(reads: Map<string, PressRead>, { recorded, says }: Kinds, owed: { recorded: Owed; says: Owed }): string[] {
  const listFor = (key: string) => (key in recorded ? owed.recorded : says.includes(key) ? owed.says : null);
  const short = [...reads].flatMap(([key, r]) => {
    const breaks = breaksOf(r, recorded[key]);
    const entry = listFor(key)?.[key];
    const owes = [...(entry?.breaks ?? [])].sort().join(", ");
    return breaks.sort().join(", ") === owes ? [] : [`${where(key, r)}: breaks [${breaks.join(", ")}], owed [${owes}]`];
  });
  const elsewhere = (list: Owed, mine: (key: string) => boolean) => Object.keys(list).filter((key) => !mine(key) || !reads.has(key)).map((key) => `${key}: owed under the other rule, or no page sends it`);
  return [...short, ...elsewhere(owed.recorded, (key) => key in recorded), ...elsewhere(owed.says, (key) => says.includes(key))];
}

/** Each `alert()` a component calls that `OWED_ALERTS` doesn't name, and each entry that no longer calls one. */
function alertFindings(calls: Map<string, number[]>, owed: Record<string, string>): string[] {
  const unowed = [...calls].filter(([key]) => !(key in owed)).map(([key, lines]) => `${key.split(" ")[0]}:${lines.join(",")}: the browser's alert(): read the failure in its region as role="alert"`);
  return [...unowed, ...Object.keys(owed).filter((key) => !calls.has(key)).map((key) => `${key}: owed, and calls no alert() now`)];
}

/** Every call of the browser's `alert()` in `src/components` and `src/app`, by `file function`. */
function alertCalls(): Map<string, number[]> {
  const out = new Map<string, number[]>();
  const files = browserModules().filter((f) => /^src\/(components|app)\//.test(f));
  for (const file of files) for (const a of alertCallsIn(file, readFileSync(path.join(ROOT, file), "utf8"))) out.set(`${file} ${a.owner}`, [...(out.get(`${file} ${a.owner}`) ?? []), a.line]);
  return out;
}

/** Each press under *A press says what it is doing until afk answers* whose word the reading can't judge that `UNJUDGED_WORD` doesn't say why of, and each entry it can judge now, or no such press has. */
function unjudgedFindings(reads: Map<string, PressRead>, says: readonly string[], unjudged: Record<string, string>): string[] {
  const unsaid = says.filter((key) => reads.has(key) && !reads.get(key)!.judged && !(key in unjudged)).map((key) => `${where(key, reads.get(key))}: the reading finds no pending state in the press's own code: say why in UNJUDGED_WORD`);
  const judged = Object.keys(unjudged).filter((key) => !says.includes(key) || !reads.has(key) || reads.get(key)!.judged).map((key) => `${key}: in UNJUDGED_WORD, and the reading judges it now, or it is no press under SAYS: take it out`);
  return [...unsaid, ...judged];
}

const owedBreaks = (owed: Owed) => Object.values(owed).reduce((n, e) => n + e.breaks.length, 0);


describe("every press is held to one of the two press rules (AFK-11244)", () => {
  const reads = pressReads();
  const kinds = { recorded: RECORDED, says: SAYS };

  it("finds the presses", () => {
    expect(reads.size).toBeGreaterThan(200);
  });

  it("lists every press under exactly one rule", () => {
    expect(kindFindings(reads, kinds), "a press in neither list, in both, or listed and sent by no page").toEqual([]);
  });

  it("says why afk only records each press listed so, and where another component draws its result", () => {
    for (const [key, r] of Object.entries(RECORDED)) {
      expect(r.why.length, `${key} says why afk only records it`).toBeGreaterThan(20);
      if (r.drawnBy) expect(reads.get(key)?.result, `${key}: the reading finds its result now: take its drawnBy out`).toBe(false);
    }
  });

  it("says why the reading can't judge a press's word, only where it can't (AFK-11750)", () => {
    expect(unjudgedFindings(reads, SAYS, UNJUDGED_WORD)).toEqual([]);
    for (const [key, why] of Object.entries(UNJUDGED_WORD)) expect(why.length, `${key} says why`).toBeGreaterThan(20);
  });

  it("owes each press that breaks its rule, with what it breaks, and only shrinks", () => {
    expect(owedFindings(reads, kinds, { recorded: OWED_RECORDED, says: OWED_SAYS }), "a press breaks its rule: meet it (a result drawn at once, no lock, no errorAlert, a failure as role=\"alert\", a word held until the result shows), or an owed entry no longer matches: take out what it no longer breaks, and lower OWED_PRESS_CEILING").toEqual([]);
    expect(owedBreaks(OWED_RECORDED), "OWED_RECORDED only shrinks").toBeLessThanOrEqual(OWED_PRESS_CEILING.recorded);
    expect(owedBreaks(OWED_SAYS), "OWED_SAYS only shrinks").toBeLessThanOrEqual(OWED_PRESS_CEILING.says);
    for (const [key, e] of Object.entries({ ...OWED_RECORDED, ...OWED_SAYS })) expect(e.todo, `${key} names the todo that brings it up`).toMatch(/^AFK-\d+$/);
  });

  it("owes each call of the browser's alert() in a component, and only shrinks", () => {
    expect(alertFindings(alertCalls(), OWED_ALERTS), "a component calls alert(): read the failure in its region as role=\"alert\", or an owed call is gone: take it out").toEqual([]);
    expect(Object.keys(OWED_ALERTS).length, "OWED_ALERTS only shrinks").toBeLessThanOrEqual(OWED_PRESS_CEILING.alerts);
  });
});

describe("what counts as a press's result, lock, errorAlert and failure line (AFK-11244)", () => {
  const rules = (text: string) => pressRulesIn("x.tsx", text).map((r) => ({ result: r.result, locks: r.locks, errorAlert: r.errorAlert.length > 0, unroled: r.unroled }));
  const none = { result: null, locks: [], errorAlert: false, unroled: [] };

  it.each([
    ["a busy state set before the write and drawn", 'function A() { const [busy, setBusy] = useState(false); async function go() { setBusy(true); await mutate("/api/a"); setBusy(false); } return <button onClick={go}>{busy ? "Saving…" : "Save"}</button>; }', none],
    ["an optimistic value drawn through a const", 'function A({ saved }) { const [pending, setPending] = useState(null); const shown = pending ?? saved; async function go(n) { setPending(n); await mutate("/api/a", { body: { n } }); } return <span onClick={() => go(1)}>{shown}</span>; }', { ...none, result: "pending" }],
    ["a value drawn through a conditional's branch", 'function A({ saved }) { const [pending, setPending] = useState(undefined); const cap = pending !== undefined ? pending : saved; async function go(n) { setPending(n); await mutate("/api/a", { body: { n } }); } return <span>{cap}</span>; }', { ...none, result: "pending" }],
    ["a value drawn as the control's value", 'function A() { const [pending, setPending] = useState(null); async function go(n) { setPending(n); await mutate("/api/a", { body: { n } }); } return <Input value={pending} onChange={(e) => go(e.target.value)} />; }', { ...none, result: "pending" }],
    ["a value updated from what the write sends", 'function A({ saved }) { const [pending, setPending] = useState({}); const days = pending.days ?? saved; async function go(next) { setPending((p) => ({ ...p, days: next })); await mutate("/api/a", { body: { days: next } }); } return <b>{days}</b>; }', { ...none, result: "pending" }],
    ["only a word, beside the stored value", 'function A({ saved }) { const [busy, setBusy] = useState(false); async function go(n) { setBusy(true); await mutate("/api/a", { body: { n } }); setBusy(false); } return <b>{saved}{busy && "Saving…"}</b>; }', none],
    ["a value drawn only as a test beside the stored value", 'function A({ saved }) { const [pending, setPending] = useState(null); async function go(n) { setPending(n); await mutate("/api/a", { body: { n } }); } return <b>{saved}{pending !== null && "Saving…"}</b>; }', none],
    ["a value the write doesn't send", 'function A({ saved }) { const [pending, setPending] = useState(null); const shown = pending ?? saved; async function go(n) { setPending(saved + 1); await mutate("/api/a", { body: { n } }); } return <b>{shown}</b>; }', none],
    ["a value set only after the write", 'function A({ saved }) { const [pending, setPending] = useState(null); const shown = pending ?? saved; async function go(n) { await mutate("/api/a", { body: { n } }); setPending(n); } return <b>{shown}</b>; }', none],
    ["a lock on the control while the write is out", 'function A({ saved }) { const [pending, setPending] = useState(null); const [out, setOut] = useState(false); const cap = pending ?? saved; async function go(n) { setOut(true); setPending(n); await mutate("/api/a", { body: { n } }); setOut(false); } return <><Button disabled={out} onClick={() => go(cap + 1)} />{cap}</>; }', { ...none, result: "pending", locks: ["out"] }],
    ["a result's own value bounding its control, which is no lock", 'function A({ saved }) { const [pending, setPending] = useState(null); const cap = pending ?? saved; async function go(n) { setPending(n); await mutate("/api/a", { body: { n } }); } return <><Button disabled={cap === 0} onClick={() => go(cap - 1)} />{cap}</>; }', { ...none, result: "pending" }],
    ["an errorAlert passed to mutate", 'function A() { async function go() { await mutate("/api/a", { errorAlert: "Could not" }); } return <b onClick={go} />; }', { ...none, errorAlert: true }],
    ["an errorAlert passed to a sender through a helper", 'function A() { const send = useWrite("POST", "/api/a"); async function patch(body, errorAlert) { await send({ body, errorAlert }); } return <b onClick={() => patch({}, "Could not")} />; }', { ...none, errorAlert: true }],
    ["an errorAlert passed to a sender given a name only where it may send", 'function A({ ready }) { const writer = useWriter(); async function go() { const send = ready && writer("POST", "/api/a"); if (!send) return; await send({ errorAlert: "Could not" }); } return <b onClick={go} />; }', { ...none, errorAlert: true }],
    ["a failure drawn with no role", 'function A() { const [error, setError] = useState(null); async function go() { const res = await mutate("/api/a"); if (!res.ok) setError(res.line); } return <div>{error && <p className="text-destructive">{error}</p>}</div>; }', { ...none, unroled: ["error"] }],
    ["a failure drawn as an alert", 'function A() { const [error, setError] = useState(null); async function go() { const res = await mutate("/api/a"); if (!res.ok) setError(res.line); } return <div>{error && <p role="alert">{error}</p>}</div>; }', none],
    ["a failure drawn inside an alert", 'function A() { const [error, setError] = useState(null); async function go() { const res = await mutate("/api/a"); if (!res.ok) setError(res.line); } return <div role="alert">{error && <span>{error}</span>}</div>; }', none],
    ["a failure handed to a component, which draws it", 'function A() { const [error, setError] = useState(null); async function go() { const res = await mutate("/api/a"); if (!res.ok) setError(res.line); } return <Failure>{error}</Failure>; }', none],
    ["a failure cleared after the write", 'function A() { const [error, setError] = useState(null); async function go() { await mutate("/api/a"); setError(null); } return <p>{error}</p>; }', none],
  ] as const)("%s", (_, text, reading) => {
    expect(rules(text)).toEqual([reading]);
  });

  it("finds each call of the browser's alert(), by the function it sits in", () => {
    const text = 'function A() { async function go() { const res = await mutate("/api/a"); if (!res.ok) alert(res.line); window.alert("x"); } return <b onClick={go} />; } function B() { return <b title="alert()" />; }';
    expect(alertCallsIn("x.tsx", text)).toEqual([{ owner: "A", line: 1 }, { owner: "A", line: 1 }]);
  });

  const routes = { "/api/a": { POST: 1 }, "/api/b": { POST: 1 } };
  const owner = (body: string) => `function A({ saved }) { const [pending, setPending] = useState(null); const shown = pending ?? saved; ${body} return <b>{shown}</b>; }`;
  const readsFor = (text: string) => readsOf("x.tsx", pressRulesIn("x.tsx", text), routes);
  const sends = (url: string, opts = "") => `async function go${url.slice(-1)}(n) { setPending(n); await mutate("${url}", { body: { n }${opts} }); }`;
  const recorded = { "x.tsx A POST /api/a": { why: "afk records it as pressed, and the next press undoes it." } };

  it("fails a press listed under neither rule, naming both", () => {
    const reads = readsFor(owner(sends("/api/a") + sends("/api/b")));
    const found = kindFindings(reads, { recorded, says: [] });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/^x\.tsx:1 \(x\.tsx A POST \/api\/b\): in neither list/);
    expect(found[0]).toContain("A press afk only records draws its result at once");
    expect(found[0]).toContain("A press says what it is doing until afk answers");
    expect(kindFindings(reads, { recorded, says: ["x.tsx A POST /api/b"] })).toEqual([]);
    expect(kindFindings(reads, { recorded, says: ["x.tsx A POST /api/b", "x.tsx A POST /api/a", "x.tsx A POST /api/c"] })).toEqual(["x.tsx A POST /api/a: listed under both rules", "x.tsx A POST /api/c: listed, and no page sends it"]);
  });

  it("holds a press afk only records to a result, no lock and no errorAlert", () => {
    const judge = (text: string, owed: Owed = {}) => owedFindings(readsFor(text), { recorded, says: [] }, { recorded: owed, says: {} });
    expect(judge(owner(sends("/api/a")))).toEqual([]);
    // Only a word, and no lock.
    expect(judge('function A({ saved }) { const [busy, setBusy] = useState(false); async function go(n) { setBusy(true); await mutate("/api/a", { body: { n } }); setBusy(false); } return <b>{saved}{busy && "Saving…"}</b>; }')).toEqual(["x.tsx:1 (x.tsx A POST /api/a): breaks [result], owed []"]);
    expect(judge(owner(sends("/api/a", ', errorAlert: "Could not"')))).toEqual(["x.tsx:1 (x.tsx A POST /api/a): breaks [errorAlert], owed []"]);
    const locked = 'function A({ saved }) { const [pending, setPending] = useState(null); const [out, setOut] = useState(false); const cap = pending ?? saved; async function go(n) { setOut(true); setPending(n); await mutate("/api/a", { body: { n } }); } return <Button disabled={out}>{cap}</Button>; }';
    expect(judge(locked)).toEqual(["x.tsx:1 (x.tsx A POST /api/a): breaks [lock], owed []"]);
    expect(judge(locked, { "x.tsx A POST /api/a": { todo: "AFK-1", breaks: ["lock"] } })).toEqual([]);
    // Where another component draws the result, `drawnBy` says so.
    const handed = { "x.tsx A POST /api/a": { why: recorded["x.tsx A POST /api/a"].why, drawnBy: "Row draws it." } };
    expect(owedFindings(readsFor('function A() { async function go(n) { await mutate("/api/a", { body: { n } }); } return <Row onSave={go} />; }'), { recorded: handed, says: [] }, { recorded: {}, says: {} })).toEqual([]);
  });

  it("fails a new errorAlert or failure with no role on a press of either kind, while the owed list holds those already there", () => {
    const says = ["x.tsx A POST /api/a"];
    const judge = (text: string, owed: Owed) => owedFindings(readsFor(text), { recorded: {}, says }, { recorded: {}, says: owed });
    const failing = 'function A() { const [busy, setBusy] = useState(false); const [error, setError] = useState(null); async function go() { setBusy(true); const res = await mutate("/api/a", { errorAlert: "Could not" }); if (!res.ok) setError(res.line); } return <b>{busy && "Saving…"}{error && <p>{error}</p>}</b>; }';
    expect(judge(failing, {})).toEqual(["x.tsx:1 (x.tsx A POST /api/a): breaks [errorAlert, unroled], owed []"]);
    expect(judge(failing, { "x.tsx A POST /api/a": { todo: "AFK-1", breaks: ["errorAlert", "unroled"] } })).toEqual([]);
    expect(alertFindings(new Map([["x.tsx A", [3]]]), {})).toEqual(['x.tsx:3: the browser\'s alert(): read the failure in its region as role="alert"']);
    expect(alertFindings(new Map([["x.tsx A", [3]]]), { "x.tsx A": "AFK-1" })).toEqual([]);
  });

  it("fails an owed entry that no longer breaks its rule", () => {
    const reads = readsFor(owner(sends("/api/a")));
    expect(owedFindings(reads, { recorded, says: [] }, { recorded: { "x.tsx A POST /api/a": { todo: "AFK-1", breaks: ["errorAlert"] } }, says: {} })).toEqual(["x.tsx:1 (x.tsx A POST /api/a): breaks [], owed [errorAlert]"]);
    expect(owedFindings(reads, { recorded, says: [] }, { recorded: {}, says: { "x.tsx A POST /api/a": { todo: "AFK-1", breaks: ["errorAlert"] } } })).toEqual(["x.tsx A POST /api/a: owed under the other rule, or no page sends it"]);
    expect(alertFindings(new Map(), { "x.tsx A": "AFK-1" })).toEqual(["x.tsx A: owed, and calls no alert() now"]);
  });
});

describe("what counts as a press's word lifting before its result shows (AFK-11750)", () => {
  const early = (text: string) => pressRulesIn("x.tsx", text).map((r) => r.early);
  const press = (body: string, after = "") => `function A({ refresh, onChanged }) { const [busy, setBusy] = useState(false); const [error, setError] = useState(null); async function go() { ${body} } ${after} return <b onClick={go}>{busy ? "Saving…" : "Save"}</b>; }`;

  it.each([
    ["a word cleared once the write returns, its read not awaited", 'setBusy(true); await mutate("/api/a"); setBusy(false); refresh();', ["busy"]],
    ["a word cleared in finally with nothing read", 'setBusy(true); try { await mutate("/api/a"); } finally { setBusy(false); }', ["busy"]],
    ["an awaited second write, which is no read", 'setBusy(true); await mutate("/api/a"); await mutate("/api/b"); setBusy(false);', ["busy"]],
    ["an awaited timer, which is no read", 'setBusy(true); await mutate("/api/a"); await new Promise((r) => setTimeout(r, 500)); setBusy(false);', ["busy"]],
    ["an awaited sleep, which is no read", 'setBusy(true); await mutate("/api/a"); await sleep(500); setBusy(false);', ["busy"]],
    ["the answer handed only to a failure's setter", 'setBusy(true); const res = await mutate("/api/a"); setError(res.line); setBusy(false);', ["busy"]],
    ["the answer handed on only after a later await", 'setBusy(true); const res = await mutate("/api/a"); setBusy(false); await refresh(); onChanged(res.data);', ["busy"]],
    ["a read awaited before the clear", 'setBusy(true); await mutate("/api/a"); await refresh(); setBusy(false);', []],
    ["a read awaited in try, the clear in finally", 'setBusy(true); try { await mutate("/api/a"); await onChanged(); } finally { setBusy(false); }', []],
    ["the write awaited inside a wrapper handed its read", 'setBusy(true); const res = await readAfter(mutate("/api/a"), refresh); setBusy(false);', []],
    ["the write chained to a read", 'setBusy(true); await mutate("/api/a").then(() => refresh()); setBusy(false);', []],
    ["the answer drawn before the clear", 'setBusy(true); const res = await mutate("/api/a"); onChanged(res.data.owner); setBusy(false);', []],
    ["the answer drawn in the clear's own render", 'setBusy(true); const res = await mutate("/api/a"); setBusy(false); if (res.ok) onChanged(res.data);', []],
    ["the answer handed straight on", 'setBusy(true); onChanged(await mutate("/api/a")); setBusy(false);', []],
    ["a clear only on the failure's path", 'setBusy(true); const res = await mutate("/api/a"); if (!res.ok) { setBusy(false); return; } refresh();', []],
    // The else of a failure's test is the success path (AFK-11892): the answer drawn there holds the word.
    ["the answer drawn in the else of a failure's test", 'setBusy(true); const res = await mutate("/api/a"); if (!res.ok) setError(res.line); else onChanged(res.data); setBusy(false);', []],
    ["a clear in the else of a failure's test, nothing read", 'setBusy(true); const res = await mutate("/api/a"); if (!res.ok) setError(res.line); else { setBusy(false); } refresh();', ["busy"]],
    ["a clear only in catch", 'setBusy(true); try { await mutate("/api/a"); } catch { setBusy(false); }', []],
    ["a word never cleared, its region closing", 'setBusy(true); await mutate("/api/a"); onClose();', []],
  ] as const)("%s", (_, body, states) => {
    expect(early(press(body))[0]).toEqual(states);
  });

  it("reads a word set in the handler that calls the function sending the write", () => {
    expect(early(press('setBusy(true); await send(); setBusy(false);', 'async function send() { await mutate("/api/a"); }')).flat()).toEqual(["busy"]);
    expect(early(press('setBusy(true); await send(); await refresh(); setBusy(false);', 'async function send() { await mutate("/api/a"); }')).flat()).toEqual([]);
    // The function the handler calls awaits the read after its write.
    expect(early(press('setBusy(true); await send(); setBusy(false);', 'async function send() { await mutate("/api/a"); await refresh(); }')).flat()).toEqual([]);
    // An arrow the handler awaits sends the write, so awaiting it reads nothing.
    expect(early(press('setBusy(true); try { await put(1); } finally { setBusy(false); } onChanged();', 'const put = (n) => mutate("/api/a", { body: { n } });')).flat()).toEqual(["busy"]);
  });

  const routes = { "/api/a": { POST: 1 } };
  const says = ["x.tsx A POST /api/a"];
  const readsFor = (text: string) => readsOf("x.tsx", pressRulesIn("x.tsx", text), routes);
  const judge = (text: string, owed: Owed) => owedFindings(readsFor(text), { recorded: {}, says }, { recorded: {}, says: owed });
  const lifting = press('setBusy(true); await mutate("/api/a"); setBusy(false); refresh();');

  it("owes a press of the other kind whose word lifts too soon, and fails a new one", () => {
    expect(judge(lifting, {})).toEqual(["x.tsx:1 (x.tsx A POST /api/a): breaks [word], owed []"]);
    expect(judge(lifting, { "x.tsx A POST /api/a": { todo: "AFK-1", breaks: ["word"] } })).toEqual([]);
    expect(judge(press('setBusy(true); await mutate("/api/a"); await refresh(); setBusy(false);'), { "x.tsx A POST /api/a": { todo: "AFK-1", breaks: ["word"] } })).toEqual(["x.tsx:1 (x.tsx A POST /api/a): breaks [], owed [word]"]);
    // A press afk only records draws its result at once, so its word is no break.
    const recorded = { "x.tsx A POST /api/a": { why: "afk records it as pressed, and the next press undoes it." } };
    expect(breaksOf(readsFor(lifting).get("x.tsx A POST /api/a")!, recorded["x.tsx A POST /api/a"])).not.toContain("word");
  });

  it("says why it can't judge a press with no pending state of its own, and only such a press", () => {
    const handed = 'function A({ onChanged }) { async function go() { await mutate("/api/a"); } return <Dialog onSend={go} />; }';
    expect(unjudgedFindings(readsFor(handed), says, {})).toEqual(["x.tsx:1 (x.tsx A POST /api/a): the reading finds no pending state in the press's own code: say why in UNJUDGED_WORD"]);
    expect(unjudgedFindings(readsFor(handed), says, { "x.tsx A POST /api/a": "Dialog holds the word around its call." })).toEqual([]);
    expect(unjudgedFindings(readsFor(lifting), says, { "x.tsx A POST /api/a": "Dialog holds the word around its call." })).toEqual(["x.tsx A POST /api/a: in UNJUDGED_WORD, and the reading judges it now, or it is no press under SAYS: take it out"]);
  });
});
