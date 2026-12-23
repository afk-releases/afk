"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { failureOf, usePressFailure } from "./usePressFailure";
import PressRefusal from "./PressRefusal";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { format } from "date-fns/format";
import { formatDistanceToNowStrict } from "date-fns/formatDistanceToNowStrict";
import { isToday } from "date-fns/isToday";
import { openInboxItems, type LeanInboxItem, type LeanInboxPayload } from "@/lib/domain/activity";
import { holdsOpenKickOff, kickOffCardState, type StagePayload } from "@/lib/domain/demo-deck";
import { type DocWithWriter } from "@/lib/domain/documents";
import { ROLE_LABEL, type RoleJob } from "@/lib/domain/jobs";
import { type Product } from "@/lib/domain/products";
import { type ManagerTodoLine, type ManagersPayload, type OpsSectionPayload, type RoleDoc, type RoleSessionsPayload } from "@/lib/domain/role-pages";
import { OPS_POLICY_TITLE, WORKING_AGREEMENT_TITLE, isLiveStatus, needsYou, type Exploration, type SessionStatus } from "@/lib/domain/sessions";
import { ROLE_WAKE_PROMPT } from "@/lib/wakes";
import { useDetail, type UrlHistoryMode } from "@/lib/client-data";
import { useWrite, useWriter } from "./useWrite";
import { formatUsd } from "@/lib/spend-format";
import { useLiveSession } from "@/lib/session-client";
import { Button, buttonVariants } from "@/components/ui/button";
import { AskCard } from "./ProductOverview";
import { Card } from "./OverviewCard";
import { InPlaceBack } from "./BackControl";
import { SessionWithDetails, StageSession, explorationWord } from "./Explorations";
import { EndSessionDialog, SessionHeader, SessionStatusDot, endAsksFirst } from "./SessionChrome";
import { ScreenStrip, ScreensButton, useSessionScreens } from "./Screens";
import { summaryLine } from "./Stage";
import Loading, { ReadFailed } from "./Loading";
import LoadMoreRow from "./LoadMoreRow";
import { useOlderSessions } from "@/lib/session-pages-client";
import Markdown from "./Markdown";
import { foldedProse } from "@/lib/doc-fold";
import RefChip from "./RefChip";
import RefText from "./RefText";
import { RoadmapMilestonesOrNone } from "./RoadmapMilestones";
import ToolCalls from "./ToolCalls";

/** One role's sessions, as `/managers/sessions` reads them; null before it first answers. */
export type RoleSessions = RoleSessionsPayload["roles"][number];

/** A role's sessions as its tab shows them: the latest page with the older ones loaded under it (AFK-724). */
type ShownSessions = RoleSessions & { older: { load: () => void; loading: boolean } | null };

/**
 * One standing role's place (AFK-701): where a manager exists as a thing
 * rather than as a switch, a Start button and a clock. It was a tab on its
 * product's page, and is the body of that manager's own page now
 * (`ManagerView`, AFK-832), shown while the role is on.
 *
 * Two views, switched by `?session=`. Without it, **the place**: Sessions
 * first — the running one, the latest with what each cost, today's total,
 * and Start for every role but the product manager — then the role's own
 * cards. The product manager's are the Kick-off card while one is due or
 * open, Waiting for you (AFK-1955, in place of AFK-445's Demo card), goals,
 * the Roadmap folded with Hold a kick-off, what it did since the user last
 * answered it, and past decks (AFK-461); the ops manager's
 * its Ops policy and what it is doing (AFK-441); the other two their own
 * documents. Each card says `Loading…` until its own call first answers,
 * never its empty state.
 *
 * With it, **the session in place**, under the one back to the place
 * (`InPlaceBack`, AFK-985): a step back in history when it was opened from
 * the place, a push up to it otherwise: its transcript and details pane, as
 * Explorations shows an exploration. The stage, the full-height slide and
 * transcript AFK-379 built (`StageSession`), opens for `?session=sitting`
 * and beside the product manager session holding the open kick-off alone
 * (AFK-12512). A row, the push, the bell,
 * and a Recommendations link all land here through `hrefForSession`;
 * `/sessions/<id>` shows the same session on its own page (AFK-831).
 */
export default function RoleTab({
  product,
  role,
  sessions,
  sessionsFailure = null,
  sessionId,
  onOpenSession,
  onSwitchSession,
  onChanged,
  onSessionsChanged,
  doc,
  onSelectDoc,
  beforeSessions,
  afterSessions,
  wide = false,
  foot,
}: {
  product: Product;
  role: RoleJob;
  sessions: RoleSessions | null;
  /** Why the sessions read has not answered, where it failed (AFK-4652). */
  sessionsFailure?: string | null;
  /** The session open in place, from `?session=`. */
  sessionId: string | null;
  /** Open a session in place from the place: a push, so Back closes it. */
  onOpenSession: (id: string) => void;
  /** Switch the session open in place to another of the role's: a replace, a selection refining the view. */
  onSwitchSession: (id: string) => void;
  /** Re-read the product, resolving once it has. */
  onChanged: () => unknown;
  /** Re-read the role's sessions, after a start or an end; resolves once it has. */
  onSessionsChanged: () => unknown;
  /** The page's open document (`?doc=`), shown in place when the open session keeps it. */
  doc: DocWithWriter | null;
  onSelectDoc: (id: string | null, history?: UrlHistoryMode) => void;
  /** What the page puts before Sessions: the Delivery lead's notice that its standard waits on you (AFK-1189). */
  beforeSessions?: React.ReactNode;
  /** A card the page puts after Sessions: the pass schedule, on Tech lead and UX manager (AFK-832). */
  afterSessions?: React.ReactNode;
  /** The column at 1136px rather than 768px: the Architect page while its first drawing waits (AFK-3549). */
  wide?: boolean;
  /** Last in the column, where a bar sticky at its foot stays in sight wherever the page is scrolled (AFK-3549). */
  foot?: React.ReactNode;
}) {
  // Older sessions than the latest page, a page at a time (AFK-724).
  const older = useOlderSessions<Exploration>(
    `/api/products/${encodeURIComponent(product.id)}/managers/sessions?role=${role}`,
    sessions?.more ?? null,
  );
  const shown: ShownSessions | null = sessions
    ? { ...sessions, sessions: older.merge(sessions.sessions).reverse(), older: older.more }
    : null;
  if (sessionId === SITTING_STAGE && role === "product_manager") {
    return <StageView productId={product.id} sessionId={sessionId} />;
  }
  if (sessionId) {
    const view = (
      <RoleSessionView
        productId={product.id}
        role={role}
        sessionId={sessionId}
        sessions={shown}
        failure={sessionsFailure}
        onSelect={onSwitchSession}
        onChanged={onSessionsChanged}
        doc={doc}
        onSelectDoc={onSelectDoc}
      />
    );
    return role === "product_manager" ? <ManagerSessionView productId={product.id} sessionId={sessionId} view={view} /> : view;
  }
  return (
    <Place
      product={product}
      role={role}
      sessions={shown}
      sessionsFailure={sessionsFailure}
      onOpenSession={onOpenSession}
      onChanged={onChanged}
      onSessionsChanged={onSessionsChanged}
      beforeSessions={beforeSessions}
      afterSessions={afterSessions}
      wide={wide}
      foot={foot}
    />
  );
}

/**
 * Where Start the kick-off and Rejoin land (AFK-521): `?session=sitting`, the stage
 * following whichever product manager is live rather than one session.
 * Start wakes nobody, so with none live there is no session to name, and
 * the first input wakes one — this follows it there, and on to another if
 * that one ends and a later input wakes the next.
 */
export const SITTING_STAGE = "sitting";

/**
 * The way back from a session to its role's place, ahead of whatever names
 * the session: the manager's page itself, without `?session=` or `?doc=`.
 */
function BackToPlace({ role }: { role: RoleJob }) {
  const place = usePathname();
  return (
    <InPlaceBack
      label={ROLE_LABEL[role]}
      href={place}
      // Up from a deep link: a push, so the session stays behind the place.
      onUp={() => window.history.pushState(null, "", place)}
      className="shrink-0"
    />
  );
}

/**
 * A product manager session open in place (AFK-12512): beside the stage only
 * while it prepares or presents the product's open kick-off
 * (`holdsOpenKickOff`), and otherwise as any role's session opens, a past
 * kick-off's included. It reads the stage's payload, which the place's
 * Kick-off card reads too, so it waits on that read rather than flash one
 * view and then the other, and opens as any role's where that read fails.
 */
function ManagerSessionView({
  productId,
  sessionId,
  view,
}: {
  productId: string;
  sessionId: string;
  /** The session as any role's opens: its transcript and details pane. */
  view: React.ReactNode;
}) {
  const { data, failure } = useDetail<StagePayload>(`/api/products/${encodeURIComponent(productId)}/decks`);
  if (!data) return failure ? view : <Loading />;
  const deck = data.current;
  if (!holdsOpenKickOff(deck, deck?.slides.length ?? 0, sessionId)) return view;
  return <StageView productId={productId} sessionId={sessionId} />;
}

/**
 * Any other role's session open in place (AFK-701): its transcript, with the
 * details pane Explorations gives an exploration beside it, under the
 * session header — a back row to the role's place, the role's history to
 * switch between its sessions, Details and End.
 */
function RoleSessionView({
  productId,
  role,
  sessionId,
  sessions,
  failure,
  onSelect,
  onChanged,
  doc,
  onSelectDoc,
}: {
  productId: string;
  role: RoleJob;
  sessionId: string;
  sessions: ShownSessions | null;
  /** Why the role's first read of its sessions failed, while it has none (AFK-4652). */
  failure: string | null;
  onSelect: (id: string) => void;
  onChanged: () => void;
  doc: DocWithWriter | null;
  onSelectDoc: (id: string | null, history?: UrlHistoryMode) => void;
}) {
  const rows = sessions?.sessions ?? [];
  // The header's history reads oldest first; the payload is newest first.
  const byBirth = [...rows].reverse();
  // A role's sessions are its product's, so ending one reads the product's need (AFK-2034).
  const endSession = useWrite("POST", `/api/sessions/${encodeURIComponent(sessionId)}/end`, productId);
  async function end(id: string) {
    if (!endSession) return;
    const res = await endSession({ url: `/api/sessions/${encodeURIComponent(id)}/end` });
    await onChanged();
    return failureOf("Could not end session", res);
  }
  return (
    <SessionWithDetails
      key={sessionId}
      sessionId={sessionId}
      row={rows.find((r) => r.id === sessionId) ?? null}
      rowRead={{ loaded: sessions !== null, failure }}
      header={(toggle) => (
        <SessionHeader
          sessions={byBirth}
          loaded={sessions !== null}
          failure={failure}
          more={sessions?.older ?? null}
          activeId={sessionId}
          onSelect={onSelect}
          onEnd={endSession ? end : undefined}
          actions={toggle}
          lead={<BackToPlace role={role} />}
        />
      )}
      onRevived={onChanged}
      doc={doc}
      onSelectDoc={onSelectDoc}
    />
  );
}

/**
 * The stage, full height: `StageSession` as Explorations mounts it, under a
 * way back. `sessionId` is the product manager whose transcript shows beside
 * the slides; `SITTING_STAGE` follows the live one instead (AFK-521).
 */
function StageView({
  productId,
  sessionId,
}: {
  productId: string;
  sessionId: string;
}) {
  const { data, failure } = useDetail<StagePayload>(`/api/products/${encodeURIComponent(productId)}/decks`);
  const following = sessionId === SITTING_STAGE;
  if (following && !data) return <Loading failure={failure} />;
  const shown = following ? (data?.managerSessionId ?? null) : sessionId;
  const header = (end: React.ReactNode) => () => (
    <div className="flex shrink-0 items-center gap-2 border-b border-border px-2 py-1">
      <BackToPlace role="product_manager" />
      <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">The kick-off</span>
      {end}
    </div>
  );
  if (!shown) {
    return (
      <StageSession
        sessionId={null}
        productId={productId}
        chatClassName="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
        header={header(<StageEnd productId={productId} sessionId={null} status={null} known />)}
        onRevived={() => {}}
      />
    );
  }
  return <SessionStageView key={shown} productId={productId} sessionId={shown} header={header} />;
}

/**
 * The stage beside one product manager session's transcript, with its live
 * status for End, and its screens (AFK-622): the presenter's browser and
 * simulator, so a rehearsal is watched here as any session's work is under
 * its own header.
 */
function SessionStageView({
  productId,
  sessionId,
  header,
}: {
  productId: string;
  sessionId: string;
  header: (end: React.ReactNode) => (toggle: React.ReactNode) => React.ReactNode;
}) {
  const live = useLiveSession(sessionId, useWriter());
  const { status, heard } = live;
  const { screens, folded, toggle } = useSessionScreens(sessionId, status !== "ended" && status !== "error");
  // One header while what it shows holds, so a stream frame renders the transcript and leaves it (AFK-14902).
  const headed = useCallback(
    (t: React.ReactNode) => (
      <>
        {header(
          <>
            <ScreensButton count={screens.length} folded={folded} onToggle={toggle} />
            {/* Until the stream's first frame, and while a failed first open stands, its status is only the hook's default (AFK-8506). */}
            <StageEnd productId={productId} sessionId={sessionId} status={status} known={heard} />
          </>,
        )(t)}
        <ScreenStrip sessionId={sessionId} screens={screens} folded={folded} />
      </>
    ),
    [header, screens, folded, toggle, productId, sessionId, status, heard],
  );
  return (
    <StageSession
      sessionId={sessionId}
      productId={productId}
      chatClassName="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      header={headed}
      onRevived={noRevive}
      live={live}
    />
  );
}

/** A product manager's stage revives nothing of its own. */
function noRevive() {}

/**
 * End on the stage (AFK-473): the session header's End, since product
 * manager sessions are kept off Explorations and the stage is the only place
 * a sitting is watched. Ending by hand is what holds the deck (`endByHand`),
 * so without it a sitting could only be ended through a link nobody sees.
 *
 * It asks first where a turn is in flight, as the header's End does.
 * Otherwise it ends on the press: nothing carries from a kick-off (AFK-1955).
 * Before the stream says what the session is doing it asks first, as for one
 * that is mid-turn, with no lede, and the ask closes where the stream then
 * says End no longer applies, as AFK-8507 has the header's End do (AFK-8506).
 *
 * With no product manager live (AFK-521) there is no session to end: End
 * holds the deck through the sittings route, as ending one would have.
 */
function StageEnd({
  productId,
  sessionId,
  status,
  known,
}: {
  productId: string;
  sessionId: string | null;
  status: SessionStatus | null;
  /** Whether `status` is the stream's word, not the hook's default before its first frame. */
  known: boolean;
}) {
  const pid = encodeURIComponent(productId);
  const { data, refresh } = useDetail<StagePayload>(`/api/products/${pid}/decks`);
  const [confirming, setConfirming] = useState(false);
  const [ending, setEnding] = useState(false);
  // A refusal reads beside End until it is pressed again (AFK-11246).
  const { failure, saying } = usePressFailure();
  const statusUnknown = sessionId !== null && !known;
  const canEnd = sessionId ? statusUnknown || status !== "ended" : Boolean(data?.current && !data.current.heldAt);
  const asksFirst = statusUnknown || endAsksFirst(status);
  // The stream answering, while the ask is open, that the session has ended takes the ask away.
  useEffect(() => {
    if (confirming && !canEnd) setConfirming(false);
  }, [confirming, canEnd]);
  const endIt = useWrite(
    "POST",
    sessionId ? `/api/sessions/${encodeURIComponent(sessionId)}/end` : `/api/products/${pid}/sittings/end`,
    productId,
  );

  async function runEnd() {
    if (!endIt) return;
    setConfirming(false);
    setEnding(true);
    // Ending… holds until the deck's read after it lands.
    try {
      await saying("Could not end the kick-off", endIt());
      await refresh();
    } finally {
      setEnding(false);
    }
  }

  if (!endIt) return null;
  return (
    <>
      <PressRefusal line={failure} className="min-w-0" />
      <button
        onClick={() => (asksFirst ? setConfirming(true) : void runEnd())}
        disabled={!canEnd || ending}
        title={canEnd ? "End this kick-off" : sessionId ? "This session has ended" : "This kick-off has ended"}
        className={`flex h-[26px] shrink-0 items-center rounded-[5px] px-2 text-xs text-muted-foreground hover:bg-destructive-soft hover:text-destructive focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none ${
          canEnd ? "" : "opacity-40"
        }`}
      >
        {ending ? "Ending…" : "End"}
      </button>
      {confirming && (
        <EndSessionDialog
          status={statusUnknown ? null : status}
          title="End this kick-off?"
          confirmLabel="End kick-off"
          onCancel={() => setConfirming(false)}
          onConfirm={runEnd}
        />
      )}
    </>
  );
}

/** What each role's tab says of it first, under the tab strip. */
const ROLE_INTRO: Record<RoleJob, string> = {
  product_manager:
    "It proposes everything from the goals, places its epics in the Plan, and reaches you in the Inbox after a kick-off.",
  ux_manager:
    "It answers from the UX standard, and runs the UX pass on a schedule of its own.",
  tech_lead:
    "It answers from the Verification standard, and runs the codebase pass on a schedule of its own.",
  ops_manager:
    "It works from the Ops policy, which changes only when you accept one of its recommendations.",
  security_lead:
    "It works from the Security standard, which changes only when you accept it, runs the security pass on its own schedule, is woken by new vulnerabilities, and reviews transcripts every day.",
  delivery_lead:
    "It orders upkeep, the work nobody owns, against the balance standard, which changes only when you accept it. It checks each incident is still live, and asks whoever filed a todo whether it still applies. It wakes when a todo is filed, an incident is marked, work lands, an epic is placed, dropped or delivered, the last open todo in an epic closes, and once a day.",
  architect:
    "It keeps the product's shape in three views, which change only when you accept a change, and checks each week that they still match the repos.",
};

function Place({
  product,
  role,
  sessions,
  sessionsFailure,
  onOpenSession,
  onChanged,
  onSessionsChanged,
  beforeSessions,
  afterSessions,
  wide,
  foot,
}: {
  product: Product;
  role: RoleJob;
  sessions: ShownSessions | null;
  sessionsFailure: string | null;
  onOpenSession: (id: string) => void;
  onChanged: () => unknown;
  onSessionsChanged: () => unknown;
  beforeSessions?: React.ReactNode;
  afterSessions?: React.ReactNode;
  wide: boolean;
  foot?: React.ReactNode;
}) {
  const pid = encodeURIComponent(product.id);
  const { data, failure, refresh } = useDetail<ManagersPayload>(`/api/products/${pid}/managers?role=${role}`);
  const docs = data?.otherRoles.find((r) => r.role === role)?.docs ?? null;
  const sessionsCard = (footer?: React.ReactNode) => (
    <SessionsCard
      productId={product.id}
      role={role}
      sessions={sessions}
      failure={sessionsFailure}
      onOpenSession={onOpenSession}
      onStarted={async (id) => {
        const read = onSessionsChanged();
        onOpenSession(id);
        await read;
      }}
      footer={footer}
    />
  );

  return (
    <div className={`mx-auto flex ${wide ? "max-w-[1136px]" : "max-w-3xl"} flex-col gap-4 px-4 pt-5 lg:px-6 ${foot ? "" : "pb-5"}`}>
      <p className="text-xs text-muted-foreground">{ROLE_INTRO[role]}</p>
      {role === "product_manager" ? (
        <ProductManagerCards
          product={product}
          data={data}
          failure={failure}
          sessionsCard={sessionsCard()}
          onChanged={onChanged}
          onOpenSession={onOpenSession}
        />
      ) : role === "ops_manager" ? (
        <OpsSection
          productId={product.id}
          docs={docs}
          docsFailure={failure}
          sessionsCard={sessionsCard}
          afterSessions={afterSessions}
        />
      ) : (
        <>
          {beforeSessions}
          {sessionsCard()}
          {afterSessions}
          {docs === null ? (
            <Card label="Documents">
              <Loading failure={failure} />
            </Card>
          ) : docs.length === 0 ? (
            <Card label="Documents">
              <p className="text-sm text-muted-foreground">None yet.</p>
            </Card>
          ) : (
            docs.map((d) => <RoleDocCard key={d.id} doc={d} />)
          )}
        </>
      )}
      {foot}
    </div>
  );
}

/**
 * The product manager's own cards (AFK-1955, boards *The product manager
 * page, day to day* and *just switched on*): the Kick-off card while the
 * first kick-off is unfinished or one is open, then Waiting for you, its
 * Sessions, goals, the Roadmap with Hold a kick-off, what it did since you
 * last answered it, and past decks as history.
 */
function ProductManagerCards({
  product,
  data,
  failure,
  sessionsCard,
  onChanged,
  onOpenSession,
}: {
  product: Product;
  data: ManagersPayload | null;
  /** Why the managers read has not answered, where it failed. */
  failure: string | null;
  sessionsCard: React.ReactNode;
  onChanged: () => unknown;
  onOpenSession: (id: string) => void;
}) {
  const pid = encodeURIComponent(product.id);
  const { data: decks, failure: decksFailure, refresh: refreshDecks } = useDetail<StagePayload>(`/api/products/${pid}/decks`);
  const state = decks ? kickOffCardState(decks.current, decks.current?.slides.length ?? 0).state : null;
  const open = state === "preparing" || state === "ready" || state === "in_progress";
  const kickOff = decks && (!decks.kickOffHeld || open) && (
    <KickOffCard
      product={product}
      decks={decks}
      onChanged={onChanged}
      onDecksChanged={refreshDecks}
      onOpenSession={onOpenSession}
    />
  );
  return (
    <>
      {kickOff}
      {/* One line for the read every kick-off card hangs on, where the Kick-off card goes (AFK-9161). */}
      {decksFailure !== null && <ReadFailed failure={decksFailure} name="The kick-off" />}
      {decks?.kickOffHeld && <WaitingCard product={product} />}
      {sessionsCard}
      <AskCard
        product={product}
        onChanged={onChanged}
        emptyText="No goals yet — the first thing to fix. The product manager proposes everything from them. Click to add."
      />
      <RoadmapCard
        product={product}
        roadmap={data?.roadmap ?? null}
        milestones={data?.milestones ?? null}
        loaded={data !== null}
        failure={failure}
        canHold={!!decks?.kickOffHeld && !open}
        onHeld={() => Promise.all([onChanged(), refreshDecks()])}
      />
      {data?.since ? (
        <SinceCard since={data.since} productId={product.id} />
      ) : (
        <Card label="Since you last answered">
          <Loading failure={failure} />
        </Card>
      )}
      <PastDecksCard decks={decks} />
    </>
  );
}

/** How many of a role's ended sessions show before *Show all*. */
const SESSIONS_SHOWN = 6;

/**
 * A role's sessions, first on its tab (AFK-701): the running one, then the
 * latest, newest first, each with what its own turns cost, and today's
 * total for the role in the corner. A row opens that session in place.
 * Start holds a conversation by hand for every role but the product
 * manager, whose conversation starts from the Inbox or a kick-off. `footer` is a
 * role's own line under its rows — the ops manager's rehearsal cadence,
 * since each of its scheduled wakes is already a row here.
 */
function SessionsCard({
  productId,
  role,
  sessions,
  failure,
  onOpenSession,
  onStarted,
  footer,
}: {
  productId: string;
  role: RoleJob;
  sessions: ShownSessions | null;
  failure: string | null;
  onOpenSession: (id: string) => void;
  /** Open a started session, resolving once the sessions read after it has. */
  onStarted: (id: string) => unknown;
  footer?: React.ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const [starting, setStarting] = useState(false);
  // Start's refusal, at the head of the card until it is pressed again (AFK-11246).
  const { failure: startFailure, saying } = usePressFailure();
  const rows = sessions?.sessions ?? [];
  const live = rows.filter((s) => isLiveStatus(s.status));
  const ended = rows.filter((s) => !isLiveStatus(s.status));
  const shown = expanded ? ended : ended.slice(0, SESSIONS_SHOWN);
  // Every ended session the role has, not only the pages loaded.
  const endedTotal = sessions ? Math.max(ended.length, sessions.total - live.length) : 0;
  const explore = useWrite("POST", "/api/explorations", productId);

  async function start() {
    if (starting || !explore) return;
    setStarting(true);
    const res = await saying(
      "Could not start the role",
      explore<{ id: string }>({ body: { altitude: "product", attachId: productId, prompt: ROLE_WAKE_PROMPT, job: role } }),
    );
    // Starting… holds until the sessions read after it lands.
    if (res.ok) await onStarted(res.data.id);
    setStarting(false);
  }

  return (
    <Card
      label="Sessions"
      action={
        <span className="flex items-center gap-2.5">
          {sessions && (
            <span className="text-2xs tabular-nums text-muted-foreground">
              {formatUsd(sessions.todayUsd)} today
            </span>
          )}
          {role !== "product_manager" && explore && (
            <Button variant="outline" size="xs" onClick={start} disabled={starting}>
              {starting ? "Starting…" : "Start"}
            </Button>
          )}
        </span>
      }
    >
      <PressRefusal line={startFailure} />
      {sessions === null ? (
        <Loading failure={failure} />
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {role === "product_manager"
            ? "None yet. A kick-off, an Inbox item or something routed to it starts one."
            : "None yet. Something routed to it, a scheduled wake, or Start starts one."}
        </p>
      ) : (
        <ul className="flex flex-col">
          {live.map((s) => (
            <SessionRow key={s.id} session={s} live onOpen={() => onOpenSession(s.id)} />
          ))}
          {shown.map((s) => (
            <SessionRow key={s.id} session={s} onOpen={() => onOpenSession(s.id)} />
          ))}
        </ul>
      )}
      {/* The rest load as you scroll once shown (AFK-724); the count is all of them. */}
      {expanded && sessions?.older && <LoadMoreRow onLoad={sessions.older.load} loading={sessions.older.loading} />}
      {endedTotal > SESSIONS_SHOWN && !expanded && (
        <Button variant="ghost" size="xs" className="self-start" onClick={() => setExpanded(true)}>
          Show all {endedTotal}
        </Button>
      )}
      {footer}
    </Card>
  );
}

/**
 * One of a role's sessions: its title, ref, when, and what its turns cost.
 * The running one is lit and says what it is doing, in the word a row on
 * Explorations would use; one asking you says so whatever it is doing, as
 * `needsYou` reads it.
 */
function SessionRow({
  session: s,
  live = false,
  onOpen,
}: {
  session: Exploration;
  live?: boolean;
  onOpen: () => void;
}) {
  const asking = needsYou(s.status, s.rest, s.asks);
  return (
    <li>
      {/* Below `lg` the title takes its first line whole, wrapping, and what
          the row says about it goes on a line beneath (AFK-9115): sessions
          titled "Questions from …" read alike once the title is cut. From
          `lg` it is one line, the title giving way. A live row's dot leads
          the title's first line, never a line alone, and each ref in the
          title is a pill, whole or hidden whole. */}
      <button
        onClick={onOpen}
        className={`flex min-h-11 w-full min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 rounded-md px-2 py-3 text-left text-sm hover:bg-secondary lg:min-h-0 lg:flex-nowrap lg:py-1.5 ${
          live ? "bg-primary-soft" : ""
        }`}
      >
        <span className="min-w-0 flex-1 wrap-anywhere lg:truncate" data-testid="session-row-title">
          {live && (
            <span className="mr-2 inline-flex align-middle">
              <SessionStatusDot status={s.status} rest={s.rest} asks={s.asks} />
            </span>
          )}
          <RefText linked={false} text={s.title} />
        </span>
        <span className="flex shrink-0 items-baseline gap-2 max-lg:basis-full" data-testid="session-row-meta">
          {s.ref && <RefChip refId={s.ref} className="max-sm:hidden" />}
          {asking ? (
            <span className="shrink-0 text-2xs text-warning">needs you</span>
          ) : (
            live && (
              <span className="shrink-0 text-2xs text-muted-foreground">
                {explorationWord(s.status, s.rest, s.asks)}
              </span>
            )
          )}
          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
            {clock(s.lastActivityAt)}
          </span>
          <span className="shrink-0 font-mono text-xs tabular-nums lg:w-14 lg:text-right">
            {s.spendUsd !== undefined ? formatUsd(s.spendUsd) : ""}
          </span>
        </span>
      </button>
    </li>
  );
}

/**
 * What the Roadmap card's two lines draw (AFK-13313), so each of its four
 * states says one true thing: the milestones for its list or *No milestones
 * yet*, none where neither milestones nor a document are kept, when one line
 * says so for both; and *No roadmap yet* only where no list stands for the
 * roadmap in its place.
 */
function roadmapSays(loaded: boolean, document: boolean, milestones: ManagersPayload["milestones"]): { milestones: ManagersPayload["milestones"]; noRoadmap: boolean } {
  const neither = loaded && !document && milestones?.length === 0;
  return { milestones: neither ? null : milestones, noRoadmap: !((milestones?.length ?? 0) > 0) };
}

/** *No roadmap yet*, where the card keeps no document and no list stands for one. */
function NoRoadmap({ shown }: { shown: boolean }) {
  if (!shown) return null;
  return (
    <p className="text-sm text-muted-foreground">
      No roadmap yet. The {ROLE_LABEL.product_manager.toLowerCase()} proposes one from the
      goals at the kick-off.
    </p>
  );
}

/**
 * The Roadmap: the roadmap's milestones as a list (AFK-12522), then the
 * product manager's own document (AFK-374), read-only here,
 * and folded to about a screen's height (AFK-461) so the cards under it stay
 * in reach — a height rather than "the first section", since what the product
 * manager writes first can be housekeeping. Read it / Fold are `RoleDocCard`'s
 * verbs, offered only where there is more than the fold shows.
 */
function RoadmapCard({
  product,
  roadmap,
  milestones,
  loaded,
  failure,
  canHold,
  onHeld,
}: {
  product: Product;
  roadmap: ManagersPayload["roadmap"];
  /** The roadmap's milestones in its order (AFK-12522); null where the read carries none, as a server before it. */
  milestones: ManagersPayload["milestones"];
  loaded: boolean;
  failure: string | null;
  /** Hold a kick-off is offered: a kick-off has been held before and none is open (AFK-1955). */
  canHold: boolean;
  /** Re-read what a held kick-off changes, resolving once it has. */
  onHeld: () => unknown;
}) {
  const [open, setOpen] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const content = roadmap?.content;
  const says = roadmapSays(loaded, !!roadmap, milestones);

  // Whether the fold hides anything: measured folded, and kept while open,
  // or while a ref inside has keyboard focus and the fold opens for it
  // (AFK-7857), so Read it stays next in the Tab order.
  useLayoutEffect(() => {
    const el = body.current;
    if (!el || open) return;
    const measure = () => {
      if (el.contains(document.activeElement) && document.activeElement?.matches(":focus-visible")) return;
      setOverflows(el.scrollHeight > el.clientHeight + 1);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [content, open]);

  return (
    <Card
      label="Roadmap"
      action={
        roadmap && (
          <span className="text-2xs text-muted-foreground">
            rewritten {formatDistanceToNowStrict(new Date(roadmap.updatedAt), { addSuffix: true })}
          </span>
        )
      }
    >
      <RoadmapMilestonesOrNone milestones={says.milestones} />
      {!loaded ? (
        <Loading failure={failure} />
      ) : roadmap ? (
        <>
          <div className="group/roadmap relative">
            {/* A ref under the fold opens it while it has keyboard focus, so
                Tab never walks a link out of sight (the UX standard's
                *A clamp never hides a link that takes focus*, AFK-7857). */}
            <div
              ref={body}
              data-testid="roadmap-body"
              className={`text-sm ${
                open
                  ? ""
                  : "max-h-96 overflow-hidden has-[:focus-visible]:max-h-none has-[:focus-visible]:overflow-visible"
              }`}
              onBlur={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) e.currentTarget.scrollTop = 0;
              }}
            >
              <Markdown>{roadmap.content}</Markdown>
            </div>
            {!open && overflows && (
              <div className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-b from-transparent to-card group-has-[:focus-visible]/roadmap:hidden" />
            )}
          </div>
          {(open || overflows) && (
            <Button variant="ghost" size="xs" className="self-start" onClick={() => setOpen((o) => !o)}>
              {open ? "Fold" : "Read it"}
            </Button>
          )}
        </>
      ) : (
        <NoRoadmap shown={says.noRoadmap} />
      )}
      <p className="text-xs text-muted-foreground">
        The {ROLE_LABEL.product_manager.toLowerCase()} owns this and rewrites it. Redirect it from What to
        place next in your Inbox, or hold a kick-off for a bigger rethink.
      </p>
      {canHold && <HoldKickOff productId={product.id} onHeld={onHeld} />}
    </Card>
  );
}

/**
 * The Roadmap's Hold a kick-off: Preparing… holds until afk answers and the
 * reads after it land; a refusal reads under it until it is pressed again
 * (AFK-11246). Nothing where the gate refuses it.
 */
function HoldKickOff({ productId, onHeld }: { productId: string; onHeld: () => unknown }) {
  const [holding, setHolding] = useState(false);
  const { failure, saying } = usePressFailure();
  const hold = useWrite("POST", `/api/products/${encodeURIComponent(productId)}/kick-offs`, productId);
  if (!hold) return null;
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        className="self-start"
        disabled={holding}
        onClick={async () => {
          setHolding(true);
          const res = await saying("Could not hold a kick-off", hold());
          if (res.ok) await onHeld();
          setHolding(false);
        }}
      >
        {holding ? "Preparing…" : "Hold a kick-off"}
      </Button>
      <PressRefusal line={failure} />
    </>
  );
}

/** What the product manager did since the user last answered it, on a slide or one of its Inbox items (AFK-1955). */
function SinceCard({ since, productId }: { since: NonNullable<ManagersPayload["since"]>; productId: string }) {
  const empty =
    since.placed.length === 0 &&
    since.movedBack.length === 0 &&
    since.filed.length === 0 &&
    since.looseEnds.length === 0 &&
    since.journeysAdded.length === 0;
  return (
    <Card
      label="Since you last answered"
      action={
        since.at && (
          <span className="text-2xs text-muted-foreground">
            since {format(new Date(since.at), "d MMM, HH:mm")}
          </span>
        )
      }
    >
      {empty ? (
        <p className="text-sm text-muted-foreground">Nothing placed, filed or routed to it yet.</p>
      ) : (
        <>
          {since.placed.length > 0 && (
            <div className="flex flex-col gap-1">
              <h3 className="text-xs font-medium">Placed in your Plan</h3>
              <ul className="flex flex-col gap-1">
                {since.placed.map((l, i) => (
                  <li key={`${l.ref}-${i}`} className="flex min-w-0 items-baseline gap-2 text-sm">
                    <TodoLink productId={productId} line={l} />
                    {l.where && (
                      <span className="shrink-0 text-2xs text-muted-foreground">
                        {l.where === "front" ? "at the front" : l.where === "before" ? "ahead of another" : "at the end"}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {since.movedBack.length > 0 && (
            <div className="flex flex-col gap-1">
              <h3 className="text-xs font-medium">Moved back</h3>
              <ul className="flex flex-col gap-1.5">
                {since.movedBack.map((l, i) => (
                  <li key={`${l.ref}-${i}`} className="flex flex-col gap-0.5 text-sm">
                    <span className="flex min-w-0 items-baseline gap-2">
                      <TodoLink productId={productId} line={l} />
                      {!l.hidden && (
                        <span className="shrink-0 text-2xs text-muted-foreground">
                          {l.out ? "to Not placed yet" : "later in the order"}
                        </span>
                      )}
                    </span>
                    {l.why && <span className="text-xs">{l.why}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <TodoLines label="Filed" lines={since.filed} productId={productId} />
          <TodoLines label="Journeys added" lines={since.journeysAdded} productId={productId} />
          {since.looseEnds.length > 0 && (
            <div className="flex flex-col gap-1">
              <h3 className="text-xs font-medium">Loose ends</h3>
              <ul className="flex flex-col gap-1.5">
                {since.looseEnds.map((l, i) => (
                  <li key={`${l.ref}-${i}`} className="flex flex-col gap-0.5 text-sm">
                    <span className="flex min-w-0 items-baseline gap-2">
                      <TodoLink productId={productId} line={l} />
                      {!l.hidden && (
                        <span className="shrink-0 text-2xs text-muted-foreground">
                          {l.taken ? "taken" : "homed"}
                        </span>
                      )}
                    </span>
                    {l.question && <span className="line-clamp-2 text-xs text-muted-foreground">{l.question}</span>}
                    {(l.why || l.answer) && (
                      <span className="text-xs">{l.why ?? l.answer}</span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </Card>
  );
}

function TodoLines({
  label,
  lines,
  productId,
}: {
  label: string;
  lines: ManagerTodoLine[];
  productId: string;
}) {
  if (lines.length === 0) return null;
  return (
    <div className="flex flex-col gap-1">
      <h3 className="text-xs font-medium">{label}</h3>
      <ul className="flex flex-col gap-1">
        {lines.map((l, i) => (
          <li key={`${l.ref}-${i}`} className="text-sm">
            <TodoLink productId={productId} line={l} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function TodoLink({ productId, line }: { productId: string; line: ManagerTodoLine }) {
  // Work on products the reader can't see is a count with nothing to open (AFK-3786).
  if (line.hidden) return <span className="truncate text-muted-foreground">{line.title}</span>;
  // A Roadmap row with no epic or todo of its own to open (a journey's) is named alone.
  if (!line.ref) return <span className="truncate">{line.title}</span>;
  return (
    // Below `lg` the line is a control at its floor however short its words, by a minimum size (AFK-13313).
    <Link
      href={line.href ?? `/todos/${encodeURIComponent(line.ref)}`}
      className="flex min-h-11 min-w-11 items-center gap-2 hover:underline lg:min-h-0 lg:items-baseline"
    >
      <RefChip refId={line.ref} />
      <span className="truncate">{line.title}</span>
    </Link>
  );
}

/** Every deck ever assembled but the current one, as the record. */
function PastDecksCard({ decks }: { decks: StagePayload | null }) {
  const [expanded, setExpanded] = useState(false);
  if (!decks || decks.past.length === 0) return null;
  const SHOWN = 5;
  const shown = expanded ? decks.past : decks.past.slice(0, SHOWN);
  return (
    <Card label="Past decks">
      <ul className="flex flex-col gap-1 text-sm text-muted-foreground">
        {shown.map((d) => (
          <li key={d.id}>{summaryLine(d)}</li>
        ))}
      </ul>
      {decks.past.length > SHOWN && !expanded && (
        <Button variant="ghost" size="xs" className="self-start" onClick={() => setExpanded(true)}>
          Show all {decks.past.length}
        </Button>
      )}
    </Card>
  );
}

/** A clock time, with the day where it is not today. */
function clock(iso: string | Date): string {
  const d = new Date(iso);
  return isToday(d) ? format(d, "HH:mm") : format(d, "d MMM, HH:mm");
}

type PillTone = "ready" | "preparing" | "live" | "failed" | "quiet";
const PILL_TONE: Record<PillTone, string> = {
  ready: "bg-success-soft text-success",
  preparing: "bg-info-soft text-info",
  live: "bg-primary-soft text-primary",
  failed: "bg-warning-soft text-warning",
  quiet: "bg-muted text-muted-foreground",
};

function Pill({ tone, children }: { tone: PillTone; children: React.ReactNode }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium ${PILL_TONE[tone]}`}
    >
      <span
        aria-hidden
        className={`size-1.5 rounded-full bg-current ${tone === "preparing" ? "motion-safe:animate-pulse" : ""}`}
      />
      {children}
    </span>
  );
}

function StatusLine({ big, sub }: { big: string; sub?: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-[15px] font-medium">{big}</span>
      {sub && <span className="text-xs tabular-nums text-muted-foreground">{sub}</span>}
    </div>
  );
}

/**
 * The Kick-off card (AFK-1955, board *The product manager page, just
 * switched on*; the Demo card of AFK-445 until then): one card for the
 * kick-off, whose pill, status line and main action follow
 * `kickOffCardState` — the current deck, never whether a product manager
 * happens to be live. It shows until the product's first kick-off is
 * finished, and while any later one is open (`ProductManagerCards`).
 *
 * Ready → Start the kick-off; Preparing → Watch it prepare; In progress →
 * Rejoin the kick-off; Couldn't be prepared, or nothing prepared yet →
 * Prepare it, the same person-only route as Hold a kick-off. Start and
 * Rejoin open the stage at `?session=sitting`, as the Demo card did.
 */
function KickOffCard({
  product,
  decks,
  onChanged,
  onDecksChanged,
  onOpenSession,
}: {
  product: Product;
  decks: StagePayload;
  onChanged: () => unknown;
  onDecksChanged: () => unknown;
  onOpenSession: (id: string) => void;
}) {
  const deck = decks.current;
  const slides = deck?.slides ?? [];
  const card = kickOffCardState(deck, slides.length);
  const { busy, failure, start, prepare } = useKickOffPresses(product.id, onOpenSession, () => Promise.all([onChanged(), onDecksChanged()]));
  const rethink = decks.kickOffHeld;

  const prepareButton = (label: string) => prepare && (
    <Button onClick={prepare} disabled={busy !== null}>
      {busy === "prepare" ? "Preparing…" : label}
    </Button>
  );

  let pill: React.ReactNode = null;
  let body: React.ReactNode;
  let actions: React.ReactNode = null;

  switch (card.state) {
    case "ready": {
      const { cue } = card;
      pill = <Pill tone="ready">Ready</Pill>;
      body = (
        <>
          <p className="text-sm">
            {rethink
              ? `The ${ROLE_LABEL.product_manager.toLowerCase()} redrew the roadmap with the changes it proposes. Go through it together at your own pace, and say where it's wrong.`
              : `The ${ROLE_LABEL.product_manager.toLowerCase()} read your goals and drew a roadmap: its milestones in order, and proposals for the first. Go through it together at your own pace, and say where it's wrong.`}
          </p>
          <p className="text-xs text-muted-foreground">
            {rethink
              ? "When you finish, Plan's milestones change to match, and new ones join it."
              : "When you finish, its milestones join Plan and it places the first one's work. From then on, what it needs from you comes to your Inbox."}
          </p>
        </>
      );
      actions = (
        <>
          {start && (
            <Button onClick={start} disabled={busy !== null}>
              {busy === "start" ? "Starting…" : "Start the kick-off"}
            </Button>
          )}
          <span className="text-xs tabular-nums text-muted-foreground">
            {`${cue.slides} slide${cue.slides === 1 ? "" : "s"} · prepared ${clock(cue.preparedAt)}`}
          </span>
        </>
      );
      break;
    }
    case "preparing": {
      pill = <Pill tone="preparing">Preparing</Pill>;
      body = (
        <StatusLine
          big={rethink ? "Redrawing the roadmap" : "Drawing the roadmap from your goals"}
          sub={`Started ${clock(deck!.createdAt)} · ${slides.length} slide${slides.length === 1 ? "" : "s"} so far`}
        />
      );
      actions = deck!.assemblySessionId && (
        <Button variant="outline" size="sm" onClick={() => onOpenSession(deck!.assemblySessionId!)}>
          Watch it prepare
        </Button>
      );
      break;
    }
    case "in_progress": {
      const at = slides.findIndex((s) => s.id === deck!.currentSlideId);
      const answered = slides.filter((s) => s.outcome === "accepted" || s.outcome === "rejected" || s.outcome === "redirected").length;
      pill = <Pill tone="live">In progress</Pill>;
      body = (
        <>
          <StatusLine
            big={at >= 0 ? `Slide ${at + 1} of ${slides.length}` : `${slides.length} slide${slides.length === 1 ? "" : "s"}`}
            sub={answered > 0 ? `${answered} answered` : "Nothing answered yet"}
          />
          {at >= 0 && slides.length > 0 && (
            <div aria-hidden className="h-1 overflow-hidden rounded-sm bg-muted">
              <div className="h-full rounded-sm bg-primary" style={{ width: `${((at + 1) / slides.length) * 100}%` }} />
            </div>
          )}
        </>
      );
      actions = start && (
        <Button onClick={start} disabled={busy !== null}>
          {busy === "start" ? "Starting…" : "Rejoin the kick-off"}
        </Button>
      );
      break;
    }
    case "failed": {
      pill = <Pill tone="failed">Couldn&apos;t be prepared</Pill>;
      body = (
        <p className="rounded-md bg-muted px-2.5 py-2 text-xs text-muted-foreground">
          {`Stopped ${clock(card.at)}${card.reason ? `: ${card.reason}` : ""}.`}
          {deck!.assemblySessionId && (
            <>
              {" "}
              <button className="text-primary hover:underline" onClick={() => onOpenSession(deck!.assemblySessionId!)}>
                See what happened
              </button>
            </>
          )}
        </p>
      );
      actions = prepareButton("Prepare it again");
      break;
    }
    case "between": {
      body = (
        <p className="text-sm text-muted-foreground">
          {`Not prepared yet. The ${ROLE_LABEL.product_manager.toLowerCase()} draws a roadmap from your goals for you to go through together. Nothing is placed until you have.`}
        </p>
      );
      actions = prepareButton("Prepare the kick-off");
      break;
    }
  }

  return (
    <Card label="Kick-off" action={pill}>
      {body}
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      <PressRefusal line={failure} />
    </Card>
  );
}

/**
 * The Kick-off card's presses (AFK-1955): Start opens the stage, and Prepare
 * holds Preparing… until the card's reads after it land; a refusal reads
 * under the card's actions until one is pressed again (AFK-11246). Each is
 * null where the gate refuses it.
 */
function useKickOffPresses(productId: string, onOpenSession: (id: string) => void, reread: () => unknown) {
  const [busy, setBusy] = useState<"start" | "prepare" | null>(null);
  const { failure, saying } = usePressFailure();
  const pid = encodeURIComponent(productId);
  const sit = useWrite("POST", `/api/products/${pid}/sittings`, productId);
  const hold = useWrite("POST", `/api/products/${pid}/kick-offs`, productId);

  async function start() {
    if (busy || !sit) return;
    setBusy("start");
    const res = await saying("Could not start the kick-off", sit<{ id: string | null }>());
    // Starting… stands on success while the stage opens in the card's place; a refusal lifts it for the line under the card.
    // The stage follows the live product manager, whoever it turns out to
    // be: Start wakes nobody (AFK-521), so there may be none yet.
    if (!res.ok) setBusy(null);
    else onOpenSession(SITTING_STAGE);
  }

  async function prepare() {
    if (busy || !hold) return;
    setBusy("prepare");
    const res = await saying("Could not prepare the kick-off", hold<{ sessionId: string | null }>());
    if (res.ok) await reread();
    setBusy(null);
  }
  return { busy, failure, start: sit && start, prepare: hold && prepare };
}

/** What each kind of item the product manager puts in the Inbox reads as, on its row. */
const WAITING_KIND: Partial<Record<LeanInboxItem["kind"], string>> = {
  proposal: "Proposal",
  place_next: "Plan",
  question: "Question",
  demo: "Kick-off",
  stuck: "Stuck",
};

/**
 * *Waiting for you* (AFK-1955, board *The product manager page, day to
 * day*): what this product's product manager has in the user's Inbox —
 * proposals, What to place next, its own questions, a kick-off ready — in
 * place of the Demo card, its schedule and Prepare now. Read off the
 * Inbox's own lean read, filtered to the rows from "<product> product
 * manager", so it lists exactly what the Inbox lists; each row opens its
 * item there.
 */
function WaitingCard({ product }: { product: Product }) {
  const { data, failure } = useDetail<LeanInboxPayload>("/api/inbox?items=lean");
  const from = `${product.name} ${ROLE_LABEL.product_manager.toLowerCase()}`;
  const items = data ? openInboxItems(data).filter((i) => i.product?.id === product.id && i.from.lead === from) : null;
  const inbox = `/p/${encodeURIComponent(product.slug)}/inbox`;
  return (
    <Card
      label="Waiting for you"
      action={
        <Link href={inbox} className="-my-3 flex min-h-11 items-center text-2xs text-primary hover:underline lg:my-0 lg:min-h-0">
          Open the Inbox
        </Link>
      }
    >
      {items === null ? (
        <Loading failure={failure} />
      ) : items.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nothing from it is waiting for you.</p>
      ) : (
        <ul className="flex flex-col">
          {items.map((i) => (
            <li key={i.key} className="border-b border-border last:border-b-0">
              <Link
                href={`${inbox}?item=${encodeURIComponent(i.key)}`}
                className="flex min-h-11 items-center gap-3 py-1.5 hover:bg-muted/50"
              >
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className={`truncate text-sm ${i.unread ? "font-medium" : ""}`}>{i.subject}</span>
                  {i.snippet && <span className="truncate text-xs text-muted-foreground">{i.snippet}</span>}
                </span>
                <span className="shrink-0 text-2xs text-primary">{WAITING_KIND[i.kind] ?? i.kind}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs text-muted-foreground">
        It redraws a proposal after each redirect, and asks you back before placed work runs out.
      </p>
    </Card>
  );
}

/**
 * One of a role's own documents (AFK-374), read-only and folded: the tree
 * excludes a role's documents, so its tab is where the user reads what it
 * answers from — an Ops policy they accepted included, which says when they
 * accepted it.
 */
function RoleDocCard({ doc, label, children }: { doc: RoleDoc; label?: string; children?: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <Card
      label={label ?? doc.title}
      action={
        <span className="text-2xs text-muted-foreground">
          {doc.acceptedAt
            ? `accepted ${formatDistanceToNowStrict(new Date(doc.acceptedAt), { addSuffix: true })}`
            : `rewritten ${formatDistanceToNowStrict(new Date(doc.updatedAt), { addSuffix: true })}`}
          {/* A signed policy's every version is one the user accepted (AFK-1974): its History, on the Docs page. */}
          {doc.acceptedAt && (
            <>
              {" · "}
              <Link href={`/docs/${encodeURIComponent(doc.id)}?history=all`} className="underline underline-offset-2 hover:text-foreground">
                History
              </Link>
            </>
          )}
        </span>
      }
    >
      {open ? (
        <div className="text-sm">
          <Markdown>{doc.content}</Markdown>
        </div>
      ) : (
        // Its first block of prose, rendered (AFK-1996): the source's marks,
        // headings and fences never show folded, and a link stays a link.
        // While a link in it has keyboard focus the clamp opens, so Tab never
        // lands on a link the clamp hides, nor leaves the box scrolled.
        <div className="line-clamp-2 text-sm text-muted-foreground has-[:focus-visible]:line-clamp-none [&_.prose-doc>*]:my-0!">
          <Markdown copy={false}>{foldedProse(doc.content)}</Markdown>
        </div>
      )}
      <Button variant="ghost" size="xs" className="self-start" onClick={() => setOpen((o) => !o)}>
        {open ? "Fold" : "Read it"}
      </Button>
      {children}
    </Card>
  );
}

/**
 * The ops manager's tab (AFK-441, part A6 of AFK-435's plan; its own tab
 * since AFK-701), in the order the user reads it: its sessions, what the
 * policy says, what is waiting on them, then what the role is doing and has
 * done — the release train, the register's expiries, where it woke them.
 *
 * Its scheduled wakes are rows under Sessions, each titled by what woke it,
 * so the restore rehearsal those count from is the line under them.
 *
 * The policy comes with the tab's own read; the rest is
 * `/managers/ops`, which asks two tiers' `/health` and so is read apart.
 */
function OpsSection({
  productId,
  docs,
  docsFailure,
  sessionsCard,
  afterSessions,
}: {
  productId: string;
  /** Its own documents; null before the tab's read first answers. */
  docs: RoleDoc[] | null;
  /** Why that read has not answered, where it failed. */
  docsFailure: string | null;
  sessionsCard: (footer: React.ReactNode) => React.ReactNode;
  /** The page's own cards under the sessions: What watches each place (AFK-2877). */
  afterSessions?: React.ReactNode;
}) {
  const { data: ops, failure } = useDetail<OpsSectionPayload>(
    `/api/products/${encodeURIComponent(productId)}/managers/ops`,
  );
  // An unmanaged product's ops manager signs a Working agreement in its place (AFK-2654).
  const policy = docs?.find((d) => d.title === OPS_POLICY_TITLE || d.title === WORKING_AGREEMENT_TITLE) ?? null;
  const others = (docs ?? []).filter((d) => d !== policy);
  const title = policyTitle(ops, policy);
  return (
    <>
      {sessionsCard(ops && <RehearsalLine rehearsal={ops.rehearsal} />)}
      {afterSessions}
      {docs === null ? (
        <Card label={title}>
          <Loading failure={docsFailure} />
        </Card>
      ) : policy ? (
        <RoleDocCard doc={policy} label={title}>
          {ops && ops.policy.scheduleErrors.length > 0 && (
            <div className="flex flex-col gap-0.5 text-xs text-warning">
              <span className="font-medium">The ops-schedule block has lines the wakes can&apos;t read:</span>
              {ops.policy.scheduleErrors.map((e) => (
                <span key={e}>{e}</span>
              ))}
            </div>
          )}
        </RoleDocCard>
      ) : (
        <Card label={title}>
          <p className="text-sm text-muted-foreground">
            None yet. The {ROLE_LABEL.ops_manager.toLowerCase()} drafts the first
            one as a recommendation for you to accept.
          </p>
        </Card>
      )}
      {others.map((d) => (
        <RoleDocCard key={d.id} doc={d} />
      ))}
      <RecommendationsCard ops={ops} failure={failure} />
      <TrainCard ops={ops} failure={failure} />
      <ExpiriesCard ops={ops} failure={failure} />
      <WokeYouCard ops={ops} failure={failure} />
    </>
  );
}

/**
 * The policy's heading: on a product another team runs, its Working
 * agreement and the team it is for (AFK-14305); else the document's own
 * title, or the Ops policy's where there is none yet.
 */
function policyTitle(ops: OpsSectionPayload | null, policy: RoleDoc | null): string {
  if (ops?.team) return `${WORKING_AGREEMENT_TITLE} for ${ops.team}`;
  return policy?.title ?? OPS_POLICY_TITLE;
}

/** A duration the way a policy writes it: "24h", "7d", "90m" — hours up to two days. */
function span(ms: number): string {
  if (ms % 86_400_000 === 0 && ms >= 2 * 86_400_000) return `${ms / 86_400_000}d`;
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  return `${Math.round(ms / 60_000)}m`;
}

const ACCEPTED_WORDS: Record<OpsSectionPayload["accepted"][number]["kind"], string> = {
  create: "Accepted as the policy",
  edit: "Accepted a change",
  move: "Accepted a move",
  migrated: "Accepted as written, carried over from the Mandate",
};

const WAITING_WORDS: Record<string, string> = {
  update: "a rewrite of the policy",
  edit: "a change to the policy",
  move: "moving the policy out of its documents",
  delete: "deleting the policy",
};

function SessionLink({ href, children }: { href: string | null; children: React.ReactNode }) {
  return href ? (
    <Link href={href} className="min-w-0 truncate hover:underline max-lg:min-h-11 max-lg:min-w-11 max-lg:py-3">
      {children}
    </Link>
  ) : (
    <span className="min-w-0 truncate max-lg:min-h-11 max-lg:py-3">{children}</span>
  );
}

/**
 * What is waiting on the user, and what they have accepted (AFK-441). A
 * recommendation waiting is the live ops manager's parked card, which is an
 * Inbox item (AFK-685), so *Answer it* opens it there rather than offering a
 * second Accept, and the card wears no badge of its own: the Inbox's count
 * is the only one.
 */
function RecommendationsCard({ ops, failure }: { ops: OpsSectionPayload | null; failure: string | null }) {
  const SHOWN = 5;
  const [expanded, setExpanded] = useState(false);
  const accepted = ops ? (expanded ? ops.accepted : ops.accepted.slice(0, SHOWN)) : [];
  return (
    <Card label="Recommendations">
      {!ops ? (
        <Loading failure={failure} />
      ) : (
        <>
          {ops.waiting ? (
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-sm">
              <span>
                {ops.waiting.item ? "A first draft of the Ops policy is ready for you." : <>It recommends {WAITING_WORDS[ops.waiting.action] ?? "a change to the policy"}.</>}
              </span>
              <Link
                href={`/inbox?item=${encodeURIComponent(ops.waiting.item ?? `stuck:${ops.waiting.sessionId}`)}`}
                className={buttonVariants({ variant: "outline", size: "sm" })}
              >
                Answer it
              </Link>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              Nothing waiting. Each recommendation comes to you in your Inbox.
            </p>
          )}
          {ops.accepted.length > 0 && (
            <div className="flex flex-col gap-1 border-t border-border pt-2">
              <h3 className="text-xs font-medium">Accepted</h3>
              <ul className="flex flex-col gap-1">
                {accepted.map((a) => (
                  <li key={`${a.kind}-${a.at}`} className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-sm">
                    <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                      {format(new Date(a.at), "d MMM yyyy, HH:mm")}
                    </span>
                    <span>{ACCEPTED_WORDS[a.kind]}</span>
                    {a.sessionTitle && (
                      <span className="flex min-w-0 text-xs text-muted-foreground">
                        <SessionLink href={a.href}>{a.sessionTitle}</SessionLink>
                      </span>
                    )}
                  </li>
                ))}
              </ul>
              {ops.accepted.length > SHOWN && !expanded && (
                <Button variant="ghost" size="xs" className="self-start" onClick={() => setExpanded(true)}>
                  Show all {ops.accepted.length}
                </Button>
              )}
            </div>
          )}
        </>
      )}
    </Card>
  );
}

/**
 * The release train (AFK-440's reading): what is soaking to go to prod and
 * since when, the windows it may go in, whether prod already carries it, and
 * the first thing holding it. Under it, every start of a production action
 * (AFK-498) by the name the product gave it — the last promotion and revert
 * are there once a product declares them.
 */
function TrainCard({ ops, failure }: { ops: OpsSectionPayload | null; failure: string | null }) {
  if (!ops) {
    return (
      <Card label="Release train">
        <Loading failure={failure} />
      </Card>
    );
  }
  const t = ops.train;
  const c = t.candidate;
  const soak = c && (t.soakMs === null ? `On it since ${clock(c.since)}` : `A ${span(t.soakMs)} soak, from ${clock(c.since)}`);
  const window =
    t.windows.length === 0 ? null : t.windowOpen ? "Window open" : t.nextWindowAt ? `Next window ${clock(t.nextWindowAt)}` : null;
  return (
    <Card label="Release train" action={window && <Pill tone={t.windowOpen ? "ready" : "quiet"}>{window}</Pill>}>
      {c ? (
        <StatusLine
          big={`${c.build.slice(0, 7)}, from stg`}
          sub={soak ?? undefined}
        />
      ) : (
        <StatusLine big="Nothing to promote" />
      )}
      <p className="text-xs text-muted-foreground">
        {t.why.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, (iso) => clock(iso))}
      </p>
      {(t.windows.length > 0 || t.prodCommit) && (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs">
          {t.windows.length > 0 && (
            <>
              <dt className="text-muted-foreground">Windows</dt>
              <dd className="flex flex-col">
                {t.windows.map((w) => (
                  <span key={w}>{w}</span>
                ))}
              </dd>
            </>
          )}
          {t.prodCommit && (
            <>
              <dt className="text-muted-foreground">Prod</dt>
              <dd>
                <span className="font-mono">{t.prodCommit.slice(0, 7)}</span>
                {t.prodCarries === true && " · includes it"}
                {t.prodCarries === false && " · not yet"}
              </dd>
            </>
          )}
        </dl>
      )}
      <div className="flex flex-col gap-1 border-t border-border pt-2">
        <h3 className="text-xs font-medium">Tool calls</h3>
        <ToolCalls calls={ops.toolCalls} empty="No tool called yet." />
      </div>
    </Card>
  );
}

/** The expiry register (AFK-440, AFK-1139): date-owed entries first, then dated ones, soonest first. */
function ExpiriesCard({ ops, failure }: { ops: OpsSectionPayload | null; failure: string | null }) {
  return (
    <Card label="Expiries">
      {!ops ? (
        <Loading failure={failure} />
      ) : ops.expiries.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          The expiry register is empty. The {ROLE_LABEL.ops_manager.toLowerCase()} files certificates,
          keys and deadlines there.
        </p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {ops.expiries.map((e) => (
            <li key={e.id} className="flex min-w-0 flex-col gap-0.5 text-sm">
              <span className="flex min-w-0 items-baseline gap-2">
                <span className="min-w-0 truncate">
                  {e.service} · {e.whatLapses}
                </span>
                {e.expiresAt === null ? null : e.lapsed ? (
                  <span className="shrink-0 text-2xs text-warning">lapsed</span>
                ) : (
                  e.due && <span className="shrink-0 text-2xs text-warning">due</span>
                )}
              </span>
              {e.expiresAt === null ? (
                <span className="text-xs text-warning">Date owed</span>
              ) : (
                <span className="text-xs tabular-nums text-muted-foreground">
                  {e.lapsed ? "Expired" : "Expires"} {format(new Date(e.expiresAt), "d MMM yyyy")} (
                  {formatDistanceToNowStrict(new Date(e.expiresAt), { addSuffix: true })})
                  {e.wakeFrom
                    ? ` · wakes it from ${format(new Date(e.wakeFrom), "d MMM yyyy")}`
                    : " · no lead time set"}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

/**
 * The restore rehearsal the ops manager's scheduled wakes count from, under
 * its Sessions: when it last ran and how, when it is next owed, how often.
 */
function RehearsalLine({ rehearsal: r }: { rehearsal: OpsSectionPayload["rehearsal"] }) {
  const line =
    r.cadenceMs === null
      ? "The policy sets no rehearsal cadence."
      : [
          r.last
            ? `Last ${r.last.outcome} ${format(new Date(r.last.recordedAt), "d MMM")}`
            : "Never rehearsed",
          r.owedAt &&
            (Date.parse(r.owedAt) <= Date.now()
              ? "owed now"
              : `next owed ${format(new Date(r.owedAt), "d MMM")}`),
          `every ${span(r.cadenceMs)}`,
        ]
          .filter(Boolean)
          .join(" · ");
  return (
    <p className="border-t border-border pt-2 text-xs text-muted-foreground">Restore rehearsal: {line}</p>
  );
}

/**
 * Where the ops manager needed the user — the measure it is judged by, since
 * it works to need them less.
 */
function WokeYouCard({ ops, failure }: { ops: OpsSectionPayload | null; failure: string | null }) {
  return (
    <Card label="Woke you">
      {!ops ? (
        <Loading failure={failure} />
      ) : ops.wokeYou.length === 0 ? (
        <p className="text-sm text-muted-foreground">Not once in the last 30 days.</p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {ops.wokeYou.map((w) => (
            <li key={`${w.sessionId}-${w.at}`} className="flex min-w-0 flex-col gap-0.5 text-sm">
              <span>{w.line || "It stopped to ask you something"}</span>
              <span className="flex min-w-0 items-baseline gap-2 text-xs text-muted-foreground">
                <span className="shrink-0 tabular-nums">{clock(w.at)}</span>
                <SessionLink href={w.href}>{w.title}</SessionLink>
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
