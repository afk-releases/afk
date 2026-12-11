"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { SquareCheckBig } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { Scope } from "@/lib/scope";
import { useTodoPane } from "@/lib/todo-pane-client";
import Loading from "./Loading";
import TodoDetail from "./TodoDetail";
import RefColumns from "./RefColumns";
import RefSummary, { DeskReplaces, RefSectionBody } from "./RefSummary";
import { useBelowLg } from "@/hooks/use-below-lg";
import { SECTION_NAME, type RefSection } from "@/lib/ref-sections";
import { useTodoActions } from "./useTodoActions";
import { HoldScope } from "./ScopeProvider";
import PageHeader from "./PageHeader";
import { ChipIcon } from "./RefChip";
import { refTitle } from "@/lib/tab-title";
import RefText from "./RefText";
import ApprovalLines from "./ApprovalLines";
import { AmendmentRead } from "./InboxAmendmentPane";
import { useDetail } from "@/lib/client-data";
import type { HoldInbox, TodoPane } from "@/lib/domain/route-contracts";
import type { TodoNeed } from "@/lib/domain/todos";

/**
 * A todo on its own page (AFK-833): `/todos/<ref>`, what ⌘-click on a Todos
 * row, a ref chip or a push opens. The sidebar stays, moved to the todo's
 * product (`HoldScope`), and "Show in Todos" goes to its product's list with
 * it selected. A session on it opens on its own page, and `?doc=` opens an
 * attachment as in the pane.
 *
 * It draws the todo as a page, not as the card the lists draw beside their
 * rows (AFK-3451, AFK-3411's plan, Decided 1 and 6): `TodoDetail` hands it
 * its parts, the acts go into the header, and the head, the body and the
 * foot's sections into two columns (`RefColumns`).
 *
 * Its header (AFK-984) is named by the ref, as the back on a page arrived at
 * from here names it, and leads with the one back: where you came from, or
 * its product's Todos with it selected when you arrived cold. "Show in Todos"
 * is a plain action beside it, since it goes there whichever way you came.
 *
 * An ask's or a trust todo's cold back goes to the Inbox instead (AFK-3452,
 * Decided 7 of AFK-3411's plan), where the page names it: its item while it
 * waits on you, its History row once it has settled. A trust todo's main
 * column leads with its amendment, read and answered as the Inbox's pane
 * does (`AmendmentRead`), and an open ask's side column reads *Behind it*
 * as the Inbox's ask pane does.
 */
export default function TodoAlone({
  refId,
  scope,
  todosHref,
  inboxHref = null,
  section,
}: {
  refId: string;
  /** Its product, which the switcher moves to; null where the product is gone. */
  scope: Scope | null;
  /** Its product's Todos with it selected. */
  todosHref: string | null;
  /** An ask's or a trust todo's cold back: the Inbox, where its newest stay is (AFK-3452). */
  inboxHref?: string | null;
  /** One of its sections on a page of its own, below `lg` (AFK-3454). */
  section?: RefSection;
}) {
  const { pane, missing, failure, refresh } = useTodoPane(refId);
  const phone = useBelowLg();
  // A close keeps it here, showing its outcome and Reopen.
  const actions = useTodoActions(() => void refresh(), undefined, { openStarted: "page" });

  // A section's page names the section, and goes back to the ref's page:
  // a step back where it was opened from there, else up to it (AFK-3454).
  const sectionName = section && (section === "description" && pane?.todo.hold === "ask" ? "Why" : SECTION_NAME[section]);
  const header = (acts: ReactNode) =>
    section ? (
      <PageHeader
        parent={{ href: `/todos/${encodeURIComponent(refId)}`, label: refId }}
        title={sectionName!}
        tab={pane ? `${sectionName} · ${refTitle(pane.todo.ref, pane.todo.title)}` : `${sectionName} · ${refId}`}
      />
    ) : (
    <PageHeader
      parent={
        inboxHref ? { href: inboxHref, label: "Inbox" } : todosHref ? { href: todosHref, label: "Todos" } : { href: "/", label: "Overview" }
      }
      place={refId}
      // In the title's own flow, so the icon sits on the ref's capitals at
      // every pixel ratio (AFK-2534). The ref shows here and nowhere else on
      // the page (AFK-3451).
      title={
        <>
          <ChipIcon refId={refId} className="ref-icon-inline mr-2 [--ref-icon-size:16px]" />
          {refId}
        </>
      }
      // Its tab reads as it would selected in Todos, ref first (AFK-867).
      tab={pane ? refTitle(pane.todo.ref, pane.todo.title) : refId}
      // A glyph below `lg`, Todos' own from More, where the back, the ref
      // and the header's two controls leave no room for the words.
      actions={
        todosHref && (
          <Button
            variant="outline"
            size="sm"
            nativeButton={false}
            render={<Link href={todosHref} />}
            aria-label="Show in Todos"
            title="Show in Todos"
            className="size-11 px-0 lg:hidden"
          >
            <SquareCheckBig />
          </Button>
        )
      }
      // The todo's own acts, which the pane's key row holds (AFK-3451):
      // in the header at `lg`, after Show in Todos, and on a row of their
      // own below it.
      controls={
        (todosHref || acts) && (
          <>
            {todosHref && (
              <Button variant="outline" size="sm" nativeButton={false} render={<Link href={todosHref} />} className="max-lg:hidden">
                Show in Todos
              </Button>
            )}
            {acts}
          </>
        )
      }
    />
  );

  const detail = (behind: TodoNeed[] | null, behindFailure: string | null = null) =>
    pane && (
            <TodoDetail
              key={pane.todo.id}
              todo={pane.todo}
              reading={pane}
              actions={actions}
              places
              alone
              behind={behind}
              behindFailure={behindFailure}
              holdInbox={pane.holdInbox}
              lead={<TrustAmendment pane={pane} productName={scope?.kind === "product" ? scope.name : ""} onActed={() => void refresh()} />}
              page={(parts) =>
                section ? (
                  <>
                    {header(null)}
                    <RefSectionBody refId={refId} name={sectionName!}>
                      {parts.phone.sections[section]}
                    </RefSectionBody>
                  </>
                ) : phone ? (
                  <>
                    {header(parts.actions)}
                    <RefSummary refId={refId} head={parts.phone.head} lead={parts.phone.lead}>
                      {parts.phone.rows}
                    </RefSummary>
                  </>
                ) : (
                <>
                  {header(parts.actions)}
                  <RefColumns
                    refId={refId}
                    main={
                      <>
                        {parts.head}
                        {parts.main}
                      </>
                    }
                    side={parts.side}
                  />
                </>
                )
              }
            />
    );

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      {scope && <HoldScope scope={scope} />}
      {section && <DeskReplaces refId={refId} />}
      {missing || !pane ? (
        <>
          {header(null)}
          <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-4 pb-10 lg:px-7 lg:pt-5">
            {missing ? (
              <p className="text-sm text-muted-foreground">
                <RefText text={refId} /> is not a todo.
              </p>
            ) : (
              <Loading failure={failure} name={refId} />
            )}
          </div>
        </>
      ) : (
        pane.todo.state === "open" && pane.todo.hold === "ask" ? (
          <WithBehind refId={pane.todo.ref}>{(behind, failure) => detail(behind, failure)}</WithBehind>
        ) : (
          detail([])
        )
      )}
    </div>
  );
}

/**
 * An open ask's *Behind it* (AFK-3452): the Inbox ask pane's own read, made
 * as the page opens. Null until it answers, with why a first read failed, so
 * the phone's Needs row counts nothing before it (AFK-8506).
 */
function WithBehind({ refId, children }: { refId: string; children: (behind: TodoNeed[] | null, failure: string | null) => ReactNode }) {
  const { data, failure } = useDetail<{ behind?: TodoNeed[] }>(`/api/todos/${encodeURIComponent(refId)}/needs?behind=1`);
  return <>{children(data ? (data.behind ?? []) : null, failure)}</>;
}

/**
 * A trust todo's amendment, leading its page's main column (AFK-3452): the
 * one its newest Inbox stay names, word for word, drawn and answered as the
 * Inbox's pane does, so Accept here settles that same item. A settled one is
 * the record of what it amended, with how it settled in place of the
 * buttons. The why is the page's body, below, so it isn't drawn twice.
 */
function TrustAmendment({ pane, productName, onActed }: { pane: TodoPane; productName: string; onActed: () => void }) {
  const amendment: HoldInbox["amendment"] = pane.holdInbox?.amendment ?? null;
  const productId = pane.todo.productId;
  if (pane.todo.hold !== "trust" || !amendment) return null;
  const settled = amendment.pending ? undefined : (pane.holdInbox?.stay?.settled ?? "Settled");
  return (
    <section aria-label="The amendment" className="mt-2 flex flex-col gap-3">
      <AmendmentRead
        product={{ id: productId, name: productName }}
        amendmentId={amendment.id}
        onActed={onActed}
        why={false}
        settled={settled}
        onPage
      />
      {amendment.pending && <ApprovalLines gateKey={`amendment:${amendment.id}`} verb="acceptance" />}
    </section>
  );
}
