"use client";

import { stepParts } from "@/lib/step-links";
import { NewTabWords } from "./Markdown";
import RefText from "./RefText";

/**
 * A device check's step as the pane shows it (AFK-11897): each http or
 * https link a link at the size of the words around it, opening a new tab
 * and ending in ↗ as `Markdown`'s outside links do, and every other word
 * as `RefText` draws it.
 */
export default function StepText({ text }: { text: string }) {
  return (
    <>
      {stepParts(text).map((p, i) =>
        "href" in p ? (
          <a key={i} href={p.href} target="_blank" rel="noreferrer" className="text-primary underline underline-offset-2">
            <NewTabWords>{p.text}</NewTabWords>
          </a>
        ) : (
          <RefText key={i} text={p.text} />
        ),
      )}
    </>
  );
}
