"use client";

import type { ReactNode } from "react";
import Loading from "./Loading";
import PageHeader from "./PageHeader";

/**
 * The preamble every detail view opens with: "No such <noun>." when the
 * backing endpoint said not-found, the loading placeholder until the first
 * successful fetch, and the failure line where that first fetch failed
 * (AFK-4652), naming the page by its title unless `name` reads better.
 *
 * Not found, it is a page like any other (AFK-1236): the page header, titled
 * as the page names itself, with the one back (AFK-984). That reads where you
 * came from when you arrived from inside afk in this tab, and "‹ Overview"
 * when you arrived cold, since a thing that's gone has no parent of its own.
 */
export default function MissingOrLoading({
  missing,
  noun,
  title,
  failure = null,
  name,
}: {
  missing: boolean;
  /** Why the first read failed, as `useDetail` reports it. */
  failure?: string | null;
  /** How the failure line names the page, where its title doesn't read as a place: "This journey". */
  name?: string;
  noun: string;
  /** The page's own name, as its header has it: "Overview", "Settings", a manager's label. */
  title: string;
}) {
  if (missing) return <NotFoundPage title={title}>No such {noun}.</NotFoundPage>;
  return (
    <div className="h-full flex items-center justify-center p-6">
      <Loading failure={failure} name={name ?? title} />
    </div>
  );
}

/** A page header with its back up to Overview, over one centred line: every not-found page's shape. */
export function NotFoundPage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex h-full flex-col overflow-hidden">
      <PageHeader title={title} parent={{ href: "/", label: "Overview" }} />
      <div className="flex flex-1 items-center justify-center p-6">
        <p className="text-muted-foreground text-sm">{children}</p>
      </div>
    </div>
  );
}
