"use client";

import { useState } from "react";
import { MoreHorizontal } from "lucide-react";
import type { Product } from "@/lib/domain/products";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

/**
 * What the header owns: every way out of this product.
 *
 * The `⋯` holds Copy workspace path, then `Manage repos →`, the way to the
 * Repos card on the same Overview, so the menu never has to be complete.
 * Archive and Restore are the product's Settings' alone (AFK-980), and a
 * session adds a repo (TODO-73).
 *
 * The environment pill that stood beside it went with AFK-10070, on the UX
 * manager's call: it read the product's integration (AFK-637), and no
 * product keeps one, so every pill read one of two words that never
 * changed. Where a product's releases are is Deployments' to show.
 *
 * Below `lg` the `⋯` drops, and the header holds no control: every one of
 * its actions is on Overview, one tap away.
 */
export default function ProductHeaderControls({
  product,
  onManageRepos,
}: {
  product: Product;
  /** To the Repos card — where a repo is described and managed, completely. */
  onManageRepos: () => void;
}) {
  const [copied, setCopied] = useState(false);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            title="More"
            aria-label="More"
            className="max-lg:hidden text-muted-foreground data-popup-open:bg-muted"
          />
        }
      >
        <MoreHorizontal />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-[min(17rem,var(--available-width))]">
        <DropdownMenuItem
          onClick={() => {
            navigator.clipboard?.writeText(product.workspacePath);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}
        >
          {copied ? "Copied" : "Copy workspace path"}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={onManageRepos}>Manage repos →</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
