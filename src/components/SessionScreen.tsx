"use client";

import { useCallback, useMemo, type ReactNode } from "react";
import { failureOf } from "./usePressFailure";
import type { Exploration } from "@/lib/domain/sessions";
import { useDetail, useDoc } from "@/lib/client-data";
import type { Scope } from "@/lib/scope";
import PageHeader from "./PageHeader";
import type { BackParent } from "./BackControl";
import RefChip from "./RefChip";
import { SessionWithDetails, StageSession } from "./Explorations";
import { SessionHeader } from "./SessionChrome";
import { HoldScope } from "./ScopeProvider";
import { roleScopeOf } from "./SightProvider";
import { useWrite } from "./useWrite";
import TabTitle, { TAB_RANK } from "./TabTitle";
import { refTitle } from "@/lib/tab-title";

const CHAT = "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden";

/** The session page's header has one session to pick, so picking does nothing. */
const noSelect = () => {};

/**
 * A session on its own page (AFK-831): `/sessions/<id>`, for a Do, an
 * exploration or a role's session alike, so a ⌘-click opens it in a tab of
 * its own. Its transcript, composer and details pane are the ones a role's
 * tab opens in place (`SessionWithDetails`); the product manager session
 * holding the open kick-off is its stage, as on its tab. `?doc=` opens one of its own documents in the
 * transcript's place, as Explorations does (AFK-156).
 *
 * The sidebar follows the session's owner — its product, or its client for a
 * client-wide exploration — the switcher's rule that opening an entity moves
 * the scope (AFK-828).
 */
export default function SessionScreen({
  sessionId,
  scope,
  parent,
  refId,
  todo = false,
  title,
  stageProductId,
}: {
  sessionId: string;
  /** Its owner, which the switcher moves to; null where the owner is gone. */
  scope: Scope | null;
  /** Where its back goes when it was arrived at cold: its todo, its role, or Explorations at its scope. */
  parent: BackParent;
  refId: string | null;
  /**
   * A Do's: `refId` is its todo's, and the chip is the link to it (AFK-9314).
   * An exploration's or a role's ref is this page itself, so its chip is text.
   */
  todo?: boolean;
  title: string;
  /** The product whose stage shows beside the session: only the product manager session holding its open kick-off (AFK-12512). */
  stageProductId: string | null;
}) {
  // Its own row, for the header's status, screens and End, and for Details'
  // Owner, Started and who it waits on (AFK-1268): live status, as the lists
  // read it, and its work's owner.
  const { data: row, failure, refresh } = useDetail<Exploration>(`/api/sessions/${encodeURIComponent(sessionId)}`);
  const { doc, setSelectedDocId } = useDoc();
  // Stable, since the transcript is memoised and the page polls its row.
  const onRevived = useCallback(() => void refresh(), [refresh]);
  // Ending it is a Member's of its own scope, not the switcher's (AFK-2034).
  const endSession = useWrite("POST", `/api/sessions/${encodeURIComponent(sessionId)}/end`, scope ? roleScopeOf(scope) : undefined);
  const end = useCallback(
    async (id: string) => {
      if (!endSession) return;
      const res = await endSession({ url: `/api/sessions/${encodeURIComponent(id)}/end` });
      await refresh();
      return failureOf("Could not end session", res);
    },
    [endSession, refresh],
  );
  const sessions = useMemo(() => (row ? [row] : []), [row]);
  const todoLink = todo && refId ? `/todos/${encodeURIComponent(refId)}` : undefined;
  const header = useCallback(
    (toggle: ReactNode) => (
      <SessionHeader
        sessions={sessions}
        loaded={row !== null}
        failure={failure}
        activeId={sessionId}
        onSelect={noSelect}
        onEnd={endSession ? end : undefined}
        actions={toggle}
      />
    ),
    [sessions, row, failure, sessionId, end, endSession],
  );

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      {scope && <HoldScope scope={scope} />}
      {/* A session's own page is named by its ref, as a page arrived at from
          it reads (AFK-984); a Do's ref chip is the way to its todo
          (AFK-9314), and Details' head the way there where the chip gives
          way below `lg`. */}
      <PageHeader
        parent={parent}
        place={refId ?? title}
        lead={refId ? <RefChip refId={refId} href={todoLink} /> : undefined}
        title={title}
        tab={refTitle(refId, title)}
      />
      {doc && <TabTitle selected={doc.title} rank={TAB_RANK.doc} />}
      {stageProductId ? (
        <StageSession
          sessionId={sessionId}
          productId={stageProductId}
          chatClassName={CHAT}
          header={header}
          onRevived={onRevived}
        />
      ) : (
        <SessionWithDetails
          sessionId={sessionId}
          row={row}
          rowRead={{ loaded: row !== null, failure }}
          header={header}
          onRevived={onRevived}
          doc={doc}
          onSelectDoc={setSelectedDocId}
          todoRef={todo && refId ? refId : undefined}
        />
      )}
    </div>
  );
}
