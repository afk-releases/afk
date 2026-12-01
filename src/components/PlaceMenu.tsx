"use client";

import { useState, type ReactElement, type ReactNode } from "react";
import { Flag } from "lucide-react";
import { failureLine, readReply } from "@/lib/client-data";
import { ReadFailed } from "./Loading";
import type { ItemSpot, PlaceMenu as PlaceMenuData, PlaceMenuItem } from "@/lib/order";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuInfo,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

/** An item as a menu line names it: the ref, where it has one, and the title. */
function itemWords(item: Pick<PlaceMenuItem, "ref" | "title">): string {
  return [item.ref, item.title].filter(Boolean).join(" ");
}

/**
 * Place on a todo's or an epic's pane (AFK-3594, board *Place on a todo's
 * pane* of AFK-3553's design): *At the top*, *After an item…*, *At the end*
 * and *Into a milestone*. What it offers is read when it opens
 * (`/api/products/<id>/place`), never on a nudge. On a todo in an epic, or
 * a milestone, the heading names the item a press places (settled with
 * AFK-3553); a todo in neither becomes an item of its own.
 *
 * `trigger` is the button it opens from. `children` follows the choices:
 * what comes with it, a taking out.
 */
export default function PlaceMenu({
  productId,
  item,
  trigger,
  onPlace,
  children,
}: {
  productId: string;
  /** The item's key: `epic:`, `milestone:` or `todo:`. */
  item: string;
  trigger: ReactElement;
  /** Place it there; resolves once the press has landed or been refused. */
  onPlace: (at: ItemSpot) => Promise<void>;
  children?: ReactNode;
}) {
  const [menu, setMenu] = useState<PlaceMenuData | null>(null);
  // Why the menu's read failed, in failureLine's words (AFK-8509); each open reads again.
  const [failure, setFailure] = useState<string | null>(null);

  async function read() {
    let res: Response;
    try {
      res = await fetch(`/api/products/${encodeURIComponent(productId)}/place?item=${encodeURIComponent(item)}`);
    } catch (e) {
      setFailure(await failureLine(e));
      return;
    }
    const reply = await readReply<PlaceMenuData>(res);
    if (!reply.ok) {
      setFailure(reply.line);
      return;
    }
    setFailure(null);
    setMenu(reply.data);
  }

  const plan = menu ? `${menu.productName}'s Plan` : "the Plan";
  const heading = menu?.item ? `Place ${itemWords(menu.item)} in ${plan}` : `Place in ${plan}`;
  const after = (menu?.items ?? []).filter((i) => i.key !== item);
  const milestones = (menu?.milestones ?? []).filter((m) => `milestone:${m.id}` !== item);

  return (
    <DropdownMenu onOpenChange={(open) => void (open && read())}>
      <DropdownMenuTrigger render={trigger} />
      <DropdownMenuContent align="end" className="w-[min(20rem,var(--available-width))]">
        <DropdownMenuGroup>
          <DropdownMenuLabel className="truncate" title={heading}>
            {heading}
          </DropdownMenuLabel>
          <DropdownMenuItem onClick={() => void onPlace("top")}>At the top</DropdownMenuItem>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger disabled={!!menu && after.length === 0}>After an item…</DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="max-w-[min(22rem,var(--available-width))]">
              {!menu ? (
                <DropdownMenuInfo>
                  {failure !== null ? <ReadFailed inline failure={failure} name="The Plan" /> : "Reading the Plan…"}
                </DropdownMenuInfo>
              ) : (
                after.map((i) => (
                  <DropdownMenuItem key={i.key} onClick={() => void onPlace({ after: i.key })} title={itemWords(i)}>
                    <span className="truncate">After {itemWords(i)}</span>
                  </DropdownMenuItem>
                ))
              )}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuItem onClick={() => void onPlace("end")}>At the end</DropdownMenuItem>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuLabel>Into a milestone</DropdownMenuLabel>
          {!menu ? (
            <DropdownMenuInfo>
              {failure !== null ? <ReadFailed inline failure={failure} name="The milestones" /> : "Reading the milestones…"}
            </DropdownMenuInfo>
          ) : milestones.length === 0 ? (
            <DropdownMenuInfo>No open milestone</DropdownMenuInfo>
          ) : (
            milestones.map((m) => (
              <DropdownMenuItem key={m.id} onClick={() => void onPlace({ milestone: m.id })} title={`${m.ref} ${m.title}`}>
                <Flag aria-hidden />
                <span className="truncate">{m.title}</span>
              </DropdownMenuItem>
            ))
          )}
        </DropdownMenuGroup>
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
