"use client";

import type { AmendedDocument } from "@/lib/domain/amendments";
import { TODO_KIND_LABEL, ListedTodo, toTodoKind, type TodoHold, type TodoKind } from "@/lib/domain/todos";
import { KindGlyph } from "./KindIcon";
import RefIcon from "./RefIcon";

/**
 * What a todo is, as a glyph in its kind's hue (AFK-186), read by afk from
 * its text (AFK-3404).
 *
 * It replaced a coloured word chip. The row is laid out as Jira lays a card —
 * the title alone, then a band that leads with this and the ref — and a word
 * chip there was 50px of a 232px band saying what a 14px glyph says. Shape
 * names the kind and the hue repeats it; the word is on hover, beside every
 * glyph in the filter, and on the todo page's kind pill, which is where the
 * glyphs are learnt.
 *
 * The bare 14px lucide glyph, stroked, in an 18px box so it sits on the band's
 * 18px line without giving the row height. It is a mark, never a control:
 * nobody sets a kind (AFK-3404), so it has no menu and no place in the tab
 * order, and the todo page's pill is where a keyboard or a phone reads why.
 *
 * Beside an epic's pill it is drawn grey instead (AFK-187). A row carries one
 * colour, and where it wears a pill that colour is the epic's; shape still
 * names the kind, and the hover still says it.
 */

const BOX = "inline-flex size-[18px] shrink-0 items-center justify-center";

/**
 * The mark with no todo to read — the card a hovered ref opens, which knows a
 * kind and nothing of afk's reason. Given a hold or a milestone, it wears
 * that mark instead, as every ref to it does (AFK-1837, AFK-3404).
 */
export function KindMark({
  kind,
  hold = null,
  milestone = false,
  clickOp = false,
  muted = false,
}: {
  kind: TodoKind | null;
  hold?: TodoHold | null;
  milestone?: boolean;
  /** An ask carrying a click op (AFK-10219), which wears its own mark. */
  clickOp?: boolean;
  muted?: boolean;
}) {
  if (hold || milestone) return <OwnMark hold={hold} milestone={milestone} clickOp={clickOp} muted={muted} />;
  kind = toTodoKind(kind);
  const word = kind ? capital(TODO_KIND_LABEL[kind]) : "No kind";
  return (
    <span role="img" aria-label={word} title={word} className={BOX}>
      <KindGlyph kind={kind} muted={muted} />
    </span>
  );
}

/**
 * An ask's, a trust todo's or a milestone's mark on a row (AFK-1837,
 * AFK-3404): its own icon, as `RefIcon` draws it everywhere else the ref is,
 * so one ref never wears two icons. Never a kind's: an ask or a trust todo is
 * never read, and a milestone wears the Roadmap's Flag.
 */
function OwnMark({ hold, milestone, clickOp = false, amends, agreement, muted }: { hold: TodoHold | null; milestone: boolean; clickOp?: boolean; amends?: AmendedDocument; agreement?: true; muted: boolean }) {
  // The product is what the sight cut reads, and the row it is on has passed it.
  return (
    <span className={BOX}>
      <RefIcon kind={{ names: "todo", kind: null, hold, milestone, ...(clickOp ? { clickOp } : {}), ...(amends ? { amends } : {}), ...(agreement ? { agreement } : {}), productId: "" }} muted={muted} />
    </span>
  );
}

/**
 * The mark as it sits on a todo's row: its kind, with afk's reason on hover.
 * Inert, and out of the tab order (AFK-3404): the todo page's kind pill is
 * the control that says it to a keyboard and a phone.
 */
export default function TodoKindGlyph({
  todo,
  classifying = false,
  amends,
  agreement,
  muted = false,
}: {
  todo: Pick<ListedTodo, "kind" | "kindReason" | "milestoneAt" | "hold" | "clickOp">;
  /** afk is reading this todo right now. */
  classifying?: boolean;
  /** A trust todo's amended document, where the reading has it (AFK-11181): its mark says "Amendment" without. */
  amends?: AmendedDocument;
  /** Its amendment edits a Working agreement (AFK-11833): its mark says "Working agreement amendment". */
  agreement?: true;
  /** Beside an epic's pill (AFK-187): the glyph grey. */
  muted?: boolean;
}) {
  const kind = toTodoKind(todo.kind);
  const milestone = todo.milestoneAt != null;
  if (todo.hold || milestone) return <OwnMark hold={todo.hold} milestone={milestone} clickOp={todo.hold === "ask" && todo.clickOp != null} amends={amends} agreement={agreement} muted={muted} />;
  // Between the filing and afk's answer. Not a kind and not an absence — the
  // answer is on its way. Named in sentence case, as KindMark is (AFK-2088).
  const label = classifying && !kind ? "Being read" : kind ? capital(TODO_KIND_LABEL[kind]) : "No kind";
  const hint = kind ? kindSaid(kind, todo.kindReason) : classifying ? "afk is reading this todo" : "afk hasn't read this todo yet";
  return (
    <span role="img" aria-label={label} title={hint} className={BOX}>
      <KindGlyph kind={kind} classifying={classifying} muted={muted} />
    </span>
  );
}

/** What afk reads a todo as, in words: "afk reads this as a defect: …". */
export function kindSaid(kind: TodoKind, reason: string | null): string {
  return `afk reads this as ${ARTICLE[kind]}${TODO_KIND_LABEL[kind]}${reason ? `: ${lowerFirst(reason).replace(/\.$/, "")}` : ""}.`;
}

/** "a defect", but "debt" and "research", which are never counted. */
const ARTICLE: Record<TodoKind, string> = { feature: "a ", defect: "a ", debt: "", proof: "a ", research: "" };

function lowerFirst(s: string): string {
  return s.length > 1 && /^[A-Z][a-z]/.test(s) ? s[0].toLowerCase() + s.slice(1) : s;
}

export function capital(word: string): string {
  return `${word[0].toUpperCase()}${word.slice(1)}`;
}
