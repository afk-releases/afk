"use client";

import { rowStateLine, stateSet, type PersonState } from "@/lib/domain/person-state";
import type { LeanInboxItem } from "@/lib/domain/activity";

/**
 * An open Ask's row's last line where its person has said where they stand
 * (AFK-14300), in place of who it waits on: "On it · since Mon", "Jo Bell ·
 * On it · since Mon" to anyone else, and "Blocked on you · Jo Bell's Ask" to
 * the person it is blocked on, a block's own words in peach. `line`, the
 * row's own, where nothing is set.
 */
export default function AskRowWhy({ item, youId, line }: { item: LeanInboxItem; youId: string | null; line: string }) {
  const said = stateLine(item, youId);
  return <PeachBlock line={said ?? line} />;
}

/** A line with a block's own words in peach, "Blocked on Ana Ruiz" or "Blocked on you"; any other line as it is. */
function PeachBlock({ line }: { line: string }) {
  const at = line.indexOf("Blocked on ");
  if (at < 0) return <>{line}</>;
  const [lead, ...tail] = line.slice(at).split(" · ");
  return (
    <>
      {line.slice(0, at)}
      <span className="text-warning">{lead}</span>
      {tail.map((t) => ` · ${t}`).join("")}
    </>
  );
}

/** The state's line, where one is set on an open Ask and the reader isn't the person it is blocked on, whose own line says so; null otherwise, which keeps the row's own. */
function stateLine(item: LeanInboxItem, youId: string | null): string | null {
  const person = openState(item);
  if (!person || blockedOnReader(item, youId)) return null;
  return rowStateLine(person, youId);
}

/** Where an open Ask's person stands, where they have said. */
function openState(item: LeanInboxItem): PersonState | null {
  const person = item.settled ? null : item.ask?.person;
  return stateSet(person ?? null) ? person! : null;
}

/** Whether the reader is the person the Ask is blocked on. */
function blockedOnReader(item: LeanInboxItem, youId: string | null): boolean {
  return item.to?.blockedOn?.id === youId;
}
