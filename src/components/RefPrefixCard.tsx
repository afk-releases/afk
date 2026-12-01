"use client";

import Card from "./SettingsCard";

/**
 * The prefix a client's or a product's todos are minted under (TODO-121): a
 * card in its Settings (AFK-980). It was a chip in the page header until
 * Settings became a page at every scope.
 *
 * It reads, and does not edit: a session rotates it with update_product or
 * update_client's `todo_prefix`, since fifteen days of the UI usage record
 * found nobody pressing the card's old Change… (TODO-73). A new prefix starts
 * its own sequence at 1, and every ref already minted keeps the prefix it was
 * minted under.
 */
export default function RefPrefixCard({
  effective,
  next,
  help,
}: {
  /** What it resolves to — this one, or the one it inherits. */
  effective: string;
  /** The number the next todo will carry. */
  next: number;
  /** What the prefix is, here: whose it is and who else uses it. */
  help: React.ReactNode;
}) {
  return (
    <Card id="ref-prefix" label="Ref prefix">
      <div className="flex min-w-0 items-center gap-3">
        <span className="font-mono text-base font-semibold">{effective}-</span>
        <span className="min-w-0 truncate text-xs text-muted-foreground">
          next is {effective}-{next}
        </span>
      </div>
      <p className="text-xs text-muted-foreground">{help}</p>
    </Card>
  );
}
