"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { SquareCheckBig } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ProductEpic } from "@/lib/domain/todos";
import type { Scope } from "@/lib/scope";
import { useDetail } from "@/lib/client-data";
import { refTitle } from "@/lib/tab-title";
import Loading from "./Loading";
import EpicPane from "./EpicPane";
import { useTodoActions } from "./useTodoActions";
import { HoldScope } from "./ScopeProvider";
import PageHeader from "./PageHeader";
import { ChipIcon } from "./RefChip";
import RefColumns from "./RefColumns";
import RefSummary, { DeskReplaces, RefSectionBody } from "./RefSummary";
import { useBelowLg } from "@/hooks/use-below-lg";
import { SECTION_NAME, type RefSection } from "@/lib/ref-sections";
import RefText from "./RefText";

/**
 * An epic on its own page (AFK-3453, AFK-3411's plan, Decided 2):
 * `/todos/<ref>`, where every link to an epic goes (`epicHref`), laid out as
 * a todo's page is (`RefColumns`). `EpicPane` hands it its parts: Place and
 * the `⋯` go into the header, the pill, the title, the byline, the body,
 * the acceptance criteria and the todos into the main column, and the
 * progress, the details and who drew it into the side column.
 *
 * The sidebar moves to its home product (`HoldScope`), and "Show in Todos"
 * goes to that product's list with it selected, which is also where the back
 * goes when the page was arrived at cold. Inside Todos and Backlog an epic's
 * pill still opens its pane in place.
 */
export default function EpicAlone({
  refId,
  scope,
  todosHref,
  section,
}: {
  refId: string;
  /** Its home product, which the switcher moves to; null where the product is gone. */
  scope: Scope | null;
  /** Its home product's Todos with it selected. */
  todosHref: string | null;
  /** One of its sections on a page of its own, below `lg` (AFK-3454). */
  section?: RefSection;
}) {
  const phone = useBelowLg();
  const { data: epic, missing, failure, refresh } = useDetail<ProductEpic>(`/api/epics/${encodeURIComponent(refId)}`);
  // A member's Start opens its session on its own page, as a todo's page does.
  const actions = useTodoActions(() => void refresh(), undefined, { openStarted: "page" });

  // A section's page names the section, and goes back to the epic's page:
  // a step back where it was opened from there, else up to it (AFK-3454).
  const header = (acts: ReactNode) =>
    section ? (
      <PageHeader
        parent={{ href: `/todos/${encodeURIComponent(refId)}`, label: refId }}
        title={SECTION_NAME[section]}
        tab={epic ? `${SECTION_NAME[section]} · ${refTitle(epic.ref, epic.title)}` : `${SECTION_NAME[section]} · ${refId}`}
      />
    ) : (
    <PageHeader
      parent={todosHref ? { href: todosHref, label: "Todos" } : { href: "/", label: "Overview" }}
      place={refId}
      // The epic's tile on the ref's capitals, as a todo's page wears its
      // kind (AFK-2534). The ref shows here and nowhere else on the page.
      title={
        <>
          <ChipIcon refId={refId} className="ref-icon-inline mr-2 [--ref-icon-size:16px]" />
          {refId}
        </>
      }
      tab={epic ? refTitle(epic.ref, epic.title) : refId}
      // A glyph below `lg`, where the back, the ref and the header's two
      // controls leave no room for the words.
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

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      {scope && <HoldScope scope={scope} />}
      {section && <DeskReplaces refId={refId} />}
      {!epic ? (
        <>
          {header(null)}
          <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-4 pb-10 lg:px-7 lg:pt-5">
            {missing ? (
              <p className="text-sm text-muted-foreground">
                <RefText text={refId} /> is not an epic.
              </p>
            ) : (
              <Loading failure={failure} />
            )}
          </div>
        </>
      ) : (
        <EpicPane
          key={epic.id}
          epic={epic}
          here={epic.productId}
          actions={actions}
          onChanged={() => refresh()}
          page={(parts) =>
            section ? (
              <>
                {header(null)}
                <RefSectionBody refId={refId} name={SECTION_NAME[section]}>
                  {parts.phone.sections[section]}
                </RefSectionBody>
              </>
            ) : phone ? (
              <>
                {header(parts.actions)}
                <RefSummary refId={refId} head={parts.phone.head}>
                  {parts.phone.rows}
                </RefSummary>
              </>
            ) : (
            <>
              {header(parts.actions)}
              <RefColumns
                refId={refId}
                wide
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
      )}
    </div>
  );
}
