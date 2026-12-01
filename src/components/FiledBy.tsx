"use client";

import Link from "next/link";
import type { Actor } from "@/lib/domain/jobs";
import type { ProductTodoMaps } from "@/lib/domain/route-contracts";
import type { TodoCreator, TodoFiledBySession } from "@/lib/domain/todos";
import { useYou } from "./you-context";
import { CREATOR_LABEL } from "./CreatorAvatar";
import { FilerMark, filerRef } from "./FilerMark";

/**
 * Who filed a todo, or created an epic, as a byline says it (AFK-215,
 * AFK-228): `filed by ✳ ACME-104 Platform split`, so who and when read as one
 * sentence, and the header keeps its width for the ref and the actions. Both
 * panes wore this as a bordered chip beside the ref until then.
 *
 * Where a session did it and the store still has that row, the words are that
 * session — its ref where it is an exploration minted one (AFK-174), its name,
 * and a link into it. The ref is the pill prose wears (AFK-1836), its icon
 * saying what kind of session it is in place of the Claude asterisk, so the
 * origin reads as a piece of intent like any other. A Do or a Chat has no ref
 * of its own, so it is named by its todo's ref and that todo's icon, and an
 * exploration from before refs keeps the asterisk and reads by its name
 * alone. That is the
 * useful sentence: not "an agent wrote this" but *which agent, doing what*,
 * because the answer is almost always another todo, and reading it is how you
 * find out why this one exists. The link is the server's own
 * (`hrefForSession`), which resolves at every altitude, so a todo filed from a
 * client session or from a session on another product opens just as well as
 * one filed next door.
 *
 * The session's name is the only part that gives way: it truncates inside a
 * line that wraps, rather than pushing anything out. The person where a
 * human did it (AFK-1040), `you` to them, and `you` on a row from before; nothing but the verb for a row from before the platform recorded who,
 * or an epic no session is recorded as creating, so the byline still reads
 * `filed 17 days ago`.
 */
export default function FiledBy({
  creator,
  filedBy,
  filer,
  verb = "filed",
}: {
  creator: TodoCreator | null;
  filedBy: NonNullable<ProductTodoMaps["todoFiledBy"]>[string] | null | undefined;
  /** The person who filed it by hand (AFK-1040): named, or "you" to them. */
  filer?: Actor | null;
  /** What was done — a todo is filed, an epic is created, a document is written, a need is added (AFK-2905). */
  verb?: "filed" | "created" | "written" | "added";
}) {
  const you = useYou();
  if (!creator) return <>{verb}</>;
  if (creator === "human" && filer) return <>{verb} by {filer.id === you?.id ? "you" : filer.name}</>;
  if (creator === "human" || !filedBy) return <>{verb} by {CREATOR_LABEL[creator]}</>;
  // A session on a product you hold no role on (AFK-1131): said, never named.
  if (filedBy.hidden) return <>{verb} by a session on a product you can&apos;t see</>;
  const ref = filerRef(filedBy);
  const inner = (
    <>
      <FilerMark session={filedBy} />
      <span className="min-w-0 truncate">{filedBy.title}</span>
    </>
  );
  // Capped short of the pane's narrowest line, so the verb and the link
  // share one and the name gives way, rather than the link taking a line of
  // its own and leaving the verb stranded above it.
  const shape = "inline-flex max-w-[min(100%,15rem)] items-baseline gap-1 align-bottom";
  const said = ref ? `${ref} · ${filedBy.title}` : filedBy.title;
  return (
    <>
      {verb} by{" "}
      {filedBy.href ? (
        <Link
          href={filedBy.href}
          title={`${said} — click to open`}
          className={`${shape} decoration-dotted underline-offset-2 hover:text-foreground hover:underline`}
        >
          {inner}
        </Link>
      ) : (
        <span className={shape} title={said}>
          {inner}
        </span>
      )}
    </>
  );
}
