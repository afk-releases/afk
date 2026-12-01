"use client";

import { useCallback, useEffect } from "react";
import { failureOf } from "./usePressFailure";
import { usePagedSessions } from "@/lib/session-pages-client";
import type { LandingOnCard } from "@/lib/domain/chrome-status";
import type { HarnessSession, LandingPick } from "@/lib/domain/sessions";
import { LANDING_SESSION, landingOfSession, landingSession, landingStateWord, landingTitle, placeWords, shortDoing } from "@/lib/landing-words";
import { journeyWhen } from "@/lib/journey-steps";
import LandingRegion from "./LandingRegion";
import SessionPanel from "./SessionPanel";
import { SessionHeader, type OtherRow } from "./SessionChrome";
import { SESSION_PARAM, useSessionUrlState } from "./SessionPane";
import { InPlaceBack, useHrefWithout } from "./BackControl";
import RefText from "./RefText";
import { useWrite } from "./useWrite";
import { ReadFailed } from "./Loading";

/**
 * The session behind one Activity card.
 *
 * **The most recent one, live or ended** — not only the live one. Most cards
 * on the board have nothing running: a parked card, a Done card. Clicking one asks "what happened here?", and the
 * transcript is the answer; a region that went blank the moment a session
 * ended would refuse the question at exactly the moment it is worth asking.
 *
 * **A Verifying card shows its live Verify** (AFK-2289), in place of the
 * parked Do: `verifySessionId`, which `regionVerifySession` reads off the
 * card. The default is worked out on every read rather than fixed at
 * selection, so a card selected before its Verify starts follows it, and goes
 * back to the Do once the Do wakes. The picker lists the todo's Verify
 * rounds among its sessions, which the todo's list carries for this.
 *
 * **A card whose Do sleeps on its landing shows the landing** (AFK-2291),
 * in place of the parked Do, and keeps it once the landing ends until the Do
 * wakes; `?session=landing` (`LANDING_SESSION`) names it.
 *
 * **The picker lists every landing the todo has had** (AFK-10697), among its
 * Do and Verify rounds newest first by when each began, under Work. Picking
 * one shows it here, whatever its state and whatever became of its Do, at
 * `?session=landing:<id>`; an address naming a landing the todo doesn't have
 * falls back to the default once the list has loaded, adding no history step.
 *
 * `?session=` overrides, so a particular session deep-links and the header's
 * picker reaches the earlier ones. `ActivityView` clears it when the selected
 * card changes, which is what stops one card's session from showing under
 * another card's todo.
 *
 * No composer, and so no `+`. A todo's session starts **by mode** — Start —
 * from the buttons in the todo detail beside this, and posting
 * a typed prompt at `/api/todos/<id>/sessions` is not what that route takes.
 */
export default function ActivitySession({
  todoId,
  productId,
  todoRef,
  verifySessionId = null,
  landing = null,
  queuedReason = null,
  queuedHeldBy = null,
  onChanged,
}: {
  todoId: string;
  /** The todo's product, whose Members end its sessions. */
  productId: string;
  /** For the one line shown where the todo has never had a session, and the phone's back to its card. */
  todoRef: string;
  /** Its Verify's session, where the region shows that in place of the Do (`regionVerifySession`). */
  verifySessionId?: string | null;
  /** Its landing, where its Do sleeps on one (the board's `card.landing`). */
  landing?: LandingOnCard | null;
  /** Why its Do hasn't resumed, where its wait is over: what a failed landing's region quotes. */
  queuedReason?: string | null;
  /** The needs holding its Do instead of a slot (AFK-2787), by ref: the region names them in place of the reason. */
  queuedHeldBy?: string[] | null;
  /** A session ended here; the board's own card is now stale. */
  onChanged?: () => void;
}) {
  const [url, setParam] = useSessionUrlState();
  // A landing `?session=` names by its id (AFK-10697).
  const named = landingOfSession(url);
  const param = url === LANDING_SESSION || named !== null ? null : url;
  // The latest sessions, older ones as the history scrolls (AFK-724), and
  // always the one `?session=` names; the todo's landings ride the latest.
  const { sessions, landings, loaded, failure, refresh, more } = usePagedSessions(
    `/api/todos/${encodeURIComponent(todoId)}/sessions`,
    param,
  );
  // The landing shown: the one `?session=` names, else the card's, where
  // `?session=` names it or names nothing and there is one.
  const shownLanding = named ?? (landing !== null && (url === LANDING_SESSION || url === null) ? landing.id : null);
  // A named landing this todo doesn't have, once the list says so: the default, with no history step.
  const unknown = named !== null && loaded && named !== landing?.id && !landings.some((l) => l.id === named);
  useEffect(() => {
    if (unknown) setParam(null, "replace");
  }, [unknown, setParam]);
  const showLanding = shownLanding !== null && !unknown;
  // Below `lg` the session `In flight ›` opens is a full-screen drill-in out
  // of the card, and its back names the card by its todo's ref (AFK-986).
  const cardHref = useHrefWithout(SESSION_PARAM);

  // The URL wins, ids this list has not seen yet included: pressing Do writes
  // the new session's id to `?session=` a poll before the row reaches here.
  // The list's read names it, so the new address is one fetch that brings the
  // row (AFK-724). Otherwise its Verify where the card shows that, else the
  // newest of the Do's sessions, which the list holds oldest first.
  const activeId = param ?? verifySessionId ?? newestDo(sessions);

  // A todo's sessions are its product's, so ending one reads the product's need (AFK-2034).
  const endSession = useWrite("POST", `/api/sessions/${encodeURIComponent(activeId ?? todoId)}/end`, productId);
  const end = useCallback(
    async (id: string) => {
      if (!endSession) return;
      const res = await endSession({ url: `/api/sessions/${encodeURIComponent(id)}/end` });
      await refresh();
      onChanged?.();
      return failureOf("Could not end session", res);
    },
    [endSession, refresh, onChanged],
  );

  // Nothing has ever run on this todo — a card that has only been placed. The
  // header still draws, because the way back off a phone lives in it.
  const empty = loaded && sessions.length === 0 && activeId === null;
  const others = landingRows(landings, landing, showLanding ? shownLanding : null, (id) => setParam(landingSession(id)));

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <SessionHeader
        sessions={sessions}
        loaded={loaded}
        failure={failure}
        more={more}
        activeId={showLanding ? null : activeId}
        others={others}
        heading="Work"
        lead={
          url !== null && (
            <InPlaceBack
              label={todoRef}
              href={cardHref}
              onUp={() => window.history.pushState(null, "", cardHref)}
              className="lg:hidden"
            />
          )
        }
        onSelect={(id) => setParam(id)}
        onEnd={endSession ? end : undefined}
      />
      {showLanding ? (
        // What holds the Do back is said only beside the landing it sleeps on.
        <LandingRegion
          key={shownLanding}
          landingId={shownLanding!}
          reason={shownLanding === landing?.id ? queuedReason : null}
          heldBy={shownLanding === landing?.id ? queuedHeldBy : null}
        />
      ) : empty ? (
        <p className="p-3 text-sm text-muted-foreground">
          Nothing has run on <RefText text={todoRef} /> yet.
        </p>
      ) : failure && activeId === null ? (
        // The picker above reads only Sessions, so the line is here, beside it (AFK-4652).
        <ReadFailed failure={failure} name={`${todoRef}'s sessions`} className="p-3" />
      ) : (
        activeId && <SessionPanel key={activeId} sessionId={activeId} onRevived={refresh} ownPage />
      )}
    </div>
  );
}

/** The newest session on the todo itself, not one of its Verify rounds; the newest of all where there is none. */
function newestDo(sessions: HarnessSession[]): string | null {
  return (sessions.findLast((s) => !s.verify) ?? sessions.at(-1))?.id ?? null;
}

/**
 * The todo's landings as the picker's rows (AFK-10697), newest first: each
 * named as the todo page's Work section names it, with its state word and
 * when it ended. The card's own landing, while queued or running, keeps its
 * live words, and leads until the list has it.
 */
export function landingRows(
  landings: LandingPick[],
  card: LandingOnCard | null,
  shown: string | null,
  onPick: (id: string) => void,
): OtherRow[] {
  const rows = landings.map((l): OtherRow => {
    const live = card?.id === l.id && (card.state === "queued" || card.state === "running") ? card : null;
    const word = landingStateWord(live ?? l);
    return {
      id: landingSession(l.id),
      label: landingTitle(l),
      word,
      detail: live ? pickerDetail(live) : l.endedAt && word !== "queued" && word !== "running" ? `${word} ${journeyWhen(l.endedAt)}` : word,
      dot: landingDot(live ?? l),
      at: l.createdAt,
      active: shown === l.id,
      onPick: () => onPick(l.id),
    };
  });
  if (!card || landings.some((l) => l.id === card.id)) return rows;
  const lead: OtherRow = {
    id: landingSession(card.id),
    label: card.landed ? `Landing on ${card.repo} as ${card.landed.slice(0, 7)}` : `Landing on ${card.repo}`,
    word: landingStateWord(card),
    detail: pickerDetail(card),
    dot: landingDot(card),
    at: null,
    active: shown === card.id,
    onPick: () => onPick(card.id),
  };
  return [lead, ...rows];
}

/** A landing's dot: mauve while it runs, red where it failed or met a conflict, green once landed, muted otherwise. */
function landingDot(l: { state: string }): string {
  if (l.state === "running") return "bg-primary";
  const word = landingStateWord(l);
  if (word === "failed" || word === "conflict") return "bg-destructive";
  return word === "landed" ? "bg-success" : "bg-muted-foreground";
}

/** The picker's words for the card's landing at its row's end: its place, what it is doing, or how it ended. */
function pickerDetail(landing: LandingOnCard): string {
  if (landing.state === "queued") return placeWords(landing.ahead, landing.repo).replace(` on ${landing.repo}`, "");
  if (landing.state === "running") return shortDoing(landing.doing) ?? "running";
  return landingStateWord(landing);
}
