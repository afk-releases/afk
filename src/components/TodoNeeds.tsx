"use client";

import type { ReferenceRow } from "@/lib/domain/references";
import type { ListedTodo, TargetHold, TodoNeed, TodoNeeds } from "@/lib/domain/todos";
import { isAbandoned, isMet, needState } from "@/lib/needs";
import { hiddenRow } from "@/lib/hidden-line";
import { positionWords } from "@/lib/requests/signal";
import { waitOnAskWords } from "@/lib/domain/person-state";
import { Section, type RowAction } from "./ReferenceRow";
import IssueThread from "./IssueThread";
import Loading from "./Loading";

/**
 * What this todo needs, and what needs it: the first two sections of its foot
 * (AFK-170, moved out of the header by AFK-189).
 *
 * The words are *needs* and *needed by*, never "waits": nothing in afk holds
 * the todo or acts when a need lands, and a word that suggested otherwise
 * would be a promise nobody keeps. Every edge is listed, met ones included,
 * struck and quiet until somebody cuts them, because the edge is still a fact
 * about what this todo was built on. Only this todo's own needs can be cut
 * from here: an edge belongs to the todo that has the need.
 *
 * They lead the foot because they are the only part of it that is in your
 * way. Everything below — attachments, who names this todo, what happened
 * because of it — is a record; a need is a thing you may have to go and do
 * first, so the row carries the title you would need to decide that, which is
 * what the chip line could never do on a phone.
 *
 * **Store-backed, and they must stay so.** These come off the board the pane
 * was rendered from, not off `/references`, so they are there the moment the
 * todo is. A section that waited on the repo scan would put the one thing
 * holding up your work behind the one thing that can be slow.
 */
export default function TodoNeedsSections({
  todo,
  needs,
  onCut,
  neededByLabel = "Needed by",
  behind = [],
  behindFailure = null,
  withNeeds = true,
  only,
}: {
  todo: ListedTodo;
  needs: TodoNeeds;
  /** Absent on a closed todo, whose needs are history. */
  onCut?: (ref: string) => Promise<void>;
  /** What the second section is called: an ask's reads *Unblocks* (AFK-684). */
  neededByLabel?: string;
  /**
   * What waits further down than what needs it, nearest first: an Inbox
   * ask's *Behind it* (AFK-1021). Null on an ask while its read is on its
   * way, where the rows would go reads Loading… (AFK-8506).
   */
  behind?: TodoNeed[] | null;
  /** Why *Behind it*'s first read failed, in `failureLine`'s words, while `behind` is null (AFK-8506). */
  behindFailure?: string | null;
  /** Draw *Needs* here: off on a milestone's page, whose main column draws them (AFK-3452). */
  withNeeds?: boolean;
  /**
   * Only *Needs*, as a milestone's main column draws them (AFK-3452): open
   * first, every one shown, and the done folded behind *Show N done*.
   */
  only?: "needs";
}) {
  const cut = onCut
    ? (row: ReferenceRow): RowAction | undefined =>
        // The count of needs you can't see has nothing to cut.
        row.token
          ? { label: `Cut the need on ${row.token}`, onClick: () => void onCut(row.token) }
          : undefined
    : undefined;
  if (only === "needs") {
    const rows = rowsFor(needs.needs, todo, "needs");
    return <Section label="Needs" rows={[...rows.filter((r) => !r.closed), ...rows.filter((r) => r.closed)]} action={cut} fold={(r) => Boolean(r.closed)} />;
  }
  return (
    <>
      {withNeeds && <Section label="Needs" rows={rowsFor(needs.needs, todo, "needs")} action={cut} />}
      {/* A need on another team's issue: where it is, and the replies on it (AFK-2656). */}
      {withNeeds && needs.needs.filter((n) => n.issue && !n.hidden && n.state === "open").map((n) => <IssueThread key={n.id} need={n} />)}
      {/* Read-only, always: the edge belongs to the todo that has the need,
          so it is cut from over there. */}
      <Section label={neededByLabel} rows={[...rowsFor(needs.neededBy, todo, "needed-by"), ...(needs.holds ?? []).flatMap((h) => holdRows(h, todo))]} />
      {/* An ask's *Behind it* claims nothing before its read answers: Loading…
          where its rows would go, the shared line once it fails (AFK-8506). */}
      {behind === null && todo.hold ? (
        <Loading className="mt-3" failure={behindFailure} name="What it unblocks" />
      ) : (
        <Section label="Behind it" rows={rowsFor(behind ?? [], todo, "behind")} />
      )}
    </>
  );
}

/**
 * A section's rows: each edge the reader can see, then one count in place of
 * those on products they can't (AFK-1131), which names none of them and has
 * nothing to open or cut.
 */
function rowsFor(needs: TodoNeed[], from: ListedTodo, section: string): ReferenceRow[] {
  const hidden = needs.filter((n) => n.hidden).length;
  const rows = needs.filter((n) => !n.hidden).map((need) => rowFor(need, from));
  if (hidden === 0) return rows;
  return [...rows, hiddenRow(section, hidden)];
}

/**
 * A failed release Verify's open fix holds a delivery target (AFK-2246): no
 * edge, but in your way all the same, so *Needed by* lists the target and
 * then the open todos waiting on it, as the same rows. The target's row
 * opens Releases, where its range review line names every fix.
 */
function holdRows(hold: TargetHold, from: ListedTodo): ReferenceRow[] {
  const n = hold.waiting.length;
  const target: ReferenceRow = {
    kind: "delivery",
    id: `delivery:${hold.productId}:${hold.target}`,
    token: hold.target,
    title: "Delivery to this target, blocked until a version with this fix passes a release Verify",
    meta: n === 0 ? "" : `${n} waiting`,
    href: hold.productSlug ? `/p/${encodeURIComponent(hold.productSlug)}/releases` : null,
    external: false,
    at: null,
  };
  return [target, ...rowsFor(hold.waiting, from, `held-${hold.target}`)];
}

/**
 * One edge as a row. Everything the chip said, said again in the row's own
 * vocabulary: struck when met, peach when it closed as won't do, the other
 * product's name when the edge crosses one.
 *
 * `closed` on a row means struck-and-dimmed, so it carries `isMet` rather
 * than `state === "closed"`: a need that closed as won't do is emphatically
 * not spent — it can never be met on its own, and a human has to cut it or
 * rescope — so it draws at full strength with the peach word instead.
 *
 * "open" is never spelled. The pane already says its defaults by absence —
 * `edited` appears only when it differs from `filed` — and a row with no word
 * on it is the ordinary need.
 */
function rowFor(need: TodoNeed, from: ListedTodo): ReferenceRow {
  const foreign = need.productId !== from.productId;
  // A request says where it stands with its team, open or closed (AFK-14299).
  const meta = [foreign ? need.productName : "", need.request ? positionWords(need.request, new Date()) : need.person ? (waitOnAskWords(need.person) ?? "") : need.state === "closed" ? needState(need) : ""]
    .filter(Boolean)
    .join(" · ");
  return {
    kind: "todo",
    id: need.id,
    token: need.ref,
    title: need.title,
    meta,
    href: `/todos/${encodeURIComponent(need.ref)}`,
    external: false,
    at: null,
    closed: isMet(need),
    abandoned: isAbandoned(need),
    ...(need.request || need.person ? { stacked: true as const } : {}),
  };
}
