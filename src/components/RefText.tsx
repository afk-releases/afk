"use client";

import { Fragment, type ReactNode } from "react";
import { findRefs, refHref } from "@/lib/refs";
import RefPreview from "./RefPreview";
import { RefPillIcon, UnlinkedRefPill } from "./UnlinkedRefPill";
import { useRefPrefixes } from "./RefPrefixProvider";

/**
 * A string afk wrote or a person typed — a wait line, an Inbox subject, a
 * message bubble — with every ref in it as the pill prose wears (AFK-1839,
 * epic AFK-1834): the icon for what it names, a link, and its hover card.
 * Everything else is the string exactly as given; a peer's name stays plain
 * (`findRefs`), and so does a ref under a prefix nobody has chosen.
 *
 * `linked={false}` is for a string inside a row whose whole job is to
 * navigate (AFK-80): the pill keeps its icon but is no link of its own, so
 * the row's click stays the row's. `reach` gives each linked ref a 44pt box
 * below `lg` that the line doesn't grow by, for a line of small words a
 * phone presses refs on (AFK-14304).
 */
export default function RefText({
  text,
  linked = true,
  reach = false,
}: {
  text: string | null | undefined;
  linked?: boolean;
  reach?: boolean;
}) {
  const prefixes = useRefPrefixes();
  if (!text) return null;
  const found = findRefs(text, prefixes);
  if (found.length === 0) return <>{text}</>;
  const parts: ReactNode[] = [];
  let last = 0;
  for (const { index, length, ref } of found) {
    if (index > last) parts.push(text.slice(last, index));
    parts.push(
      <RefPill key={index} todoRef={ref} linked={linked} reach={reach}>
        {text.slice(index, index + length)}
      </RefPill>,
    );
    last = index + length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return (
    <>
      {parts.map((p, i) => (
        <Fragment key={i}>{p}</Fragment>
      ))}
    </>
  );
}

/**
 * One ref as a quiet pill holding the icon for what it names and the ref
 * (AFK-1835), so the icon is plainly part of it: an inline block that never
 * wraps, inside the line's height, so a line full of refs keeps its spacing.
 * `globals.css` draws it, wherever it sits.
 *
 * Linked, it carries its preview (AFK-136): hovering it says which todo it is
 * and whether anything is happening to it, without spending a navigation to
 * find out. One with a prefix nobody has chosen stays plain.
 */
export function RefPill({
  todoRef,
  linked = true,
  alone = false,
  reach = false,
  children,
}: {
  todoRef: string;
  linked?: boolean;
  /** On a line holding no words of its own, so a control, 44pt below `lg` (AFK-2089). */
  alone?: boolean;
  /** 44pt below `lg` as `alone` is, its margins giving the height back so its line doesn't grow (AFK-14304). */
  reach?: boolean;
  children?: ReactNode;
}) {
  const prefixes = useRefPrefixes();
  const target = refHref(todoRef, prefixes);
  const label = children ?? todoRef;
  if (!target) return <span className="font-mono text-[0.9em]">{label}</span>;
  if (!linked) return <UnlinkedRefPill todoRef={todoRef}>{children}</UnlinkedRefPill>;
  return (
    <RefPreview href={target} todoRef={todoRef} className={reach ? "ref-pill ref-pill-alone ref-pill-reach" : alone ? "ref-pill ref-pill-alone" : "ref-pill"}>
      <RefPillIcon todoRef={todoRef} />
      <span>{label}</span>
    </RefPreview>
  );
}
