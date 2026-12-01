"use client";

import { Fragment, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Ellipsis } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { DROPDOWN_PARTS, type MenuParts } from "./TodoMenu";
import { type PlanMove as Move } from "@/lib/plan-move";
import { type FoldedRow } from "@/lib/plan-rows";

/**
 * A Plan row's ⋯ menu and right-click items (AFK-1510, out of `PlanView.tsx`
 * by AFK-5965): move it, send it back, ice it or open its epic.
 */

type RowMenuProps = { row: FoldedRow; onMove?: (m: Move) => void; locked?: boolean; up?: string; down?: string };

/** Each row's ⋯: the same items as its right-click. */
export function RowMenu(props: RowMenuProps) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            title={`More for ${props.row.title}`}
            aria-label={`More for ${props.row.title}`}
            className="shrink-0 text-muted-foreground data-popup-open:bg-muted data-popup-open:text-foreground"
          />
        }
      >
        <Ellipsis />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48">
        <RowMenuItems {...props} parts={DROPDOWN_PARTS} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * A row's items (AFK-1510), drawn with `parts`: its moves, then Open the epic
 * on an epic's row, then Ice. A placed row moves within your order or back to
 * Not placed yet; a held one is placed at the top or the end; an iced one
 * thaws. A Viewer's list is Open the epic alone.
 */
export function RowMenuItems({ row, onMove, locked, up, down, parts }: RowMenuProps & { parts: MenuParts }) {
  const { Item, Separator } = parts;
  const router = useRouter();
  const key = row.key;
  const groups: ReactNode[] = [];
  if (onMove && row.state === "placed") {
    groups.push(
      <>
        <Item disabled={locked || !up} onClick={() => onMove({ place: [key], before: "top" })}>Move to top</Item>
        <Item disabled={locked || !up} onClick={() => up && onMove({ place: [key], before: up })}>Move up one</Item>
        <Item disabled={locked || !down} onClick={() => down && onMove(down === "end" ? { place: [key] } : { place: [key], before: down })}>
          Move down one
        </Item>
        <Item disabled={locked || !down} onClick={() => onMove({ place: [key] })}>Move to bottom</Item>
        <Item disabled={locked} onClick={() => onMove({ unplace: [key] })}>Back to Not placed yet</Item>
      </>,
    );
  } else if (onMove && row.state === "held") {
    groups.push(
      <>
        <Item disabled={locked} onClick={() => onMove({ place: [key], before: "top" })}>Place at top</Item>
        <Item disabled={locked} onClick={() => onMove({ place: [key] })}>Place at end</Item>
      </>,
    );
  } else if (onMove && row.state === "iced") {
    groups.push(<Item disabled={locked} onClick={() => onMove({ ice: [key], on: false })}>Thaw</Item>);
  }
  if (row.epic) {
    const href = row.epic.href;
    groups.push(<Item onClick={() => router.push(href)}>Open the epic</Item>);
  }
  if (onMove && row.state !== "iced") groups.push(<Item disabled={locked} onClick={() => onMove({ ice: [key], on: true })}>Ice</Item>);
  return (
    <>
      {groups.map((g, i) => (
        <Fragment key={i}>
          {i > 0 && <Separator />}
          {g}
        </Fragment>
      ))}
    </>
  );
}
