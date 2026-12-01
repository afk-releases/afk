"use client";

import type { ReactNode } from "react";
import type { AgreementCard as Card } from "@/lib/domain/activity";
import { TextFold } from "./ArchitectureViews";
import Markdown from "./Markdown";

/** A section's heading as the card says it (board 2): the judge's four, shortened where the template's reads long. */
const SECTION_LABEL: Record<string, string> = {
  "What is worth filing": "Worth filing",
  "What not to file": "Not to file",
};

/**
 * A Working agreement in its Inbox pane (AFK-2654, board 2 of AFK-2418's
 * design): the terms in words, one row per field, then the sections the
 * judge reads every filing against, two to a row, with the text itself
 * folded beneath. On a change, a term it changes reads as it will, with what
 * it was beneath, struck through.
 */
export function AgreementTerms({ card, fold }: { card: Card; fold: ReactNode }) {
  const before = new Map((card.before ?? []).map((r) => [r.label, r.words]));
  return (
    <>
      {card.read && <p className="text-xs text-muted-foreground">{card.read}</p>}
      <div className="flex flex-col gap-2 border-t border-border pt-3">
        <h3 className="text-2xs uppercase tracking-wide text-muted-foreground">The terms</h3>
        {card.terms.length === 0 ? (
          <p className="text-sm text-warning">Its terms don&apos;t read: the text below is all there is to judge.</p>
        ) : (
          <dl className="grid grid-cols-1 text-sm md:grid-cols-[minmax(0,11rem)_minmax(0,1fr)]">
            {card.terms.map((r) => {
              const was = card.before ? before.get(r.label) : undefined;
              const changed = card.before !== undefined && was !== r.words;
              return (
                <div key={r.label} className="contents">
                  <dt className="border-border pt-2 text-muted-foreground md:border-b md:py-1.5">{r.label}</dt>
                  <dd className="flex flex-col gap-0.5 border-b border-border pb-2 md:py-1.5">
                    <span className={changed ? "font-medium" : undefined}>{r.words}</span>
                    {changed && was !== undefined && (
                      <span className="text-xs text-muted-foreground">
                        Was: <span className="line-through">{was}</span>
                      </span>
                    )}
                    {changed && was === undefined && <span className="text-xs text-muted-foreground">New</span>}
                  </dd>
                </div>
              );
            })}
          </dl>
        )}
      </div>
      {card.sections.length > 0 && (
        <div className="grid gap-x-6 gap-y-3 md:grid-cols-2">
          {card.sections.map((s) => (
            <section key={s.heading} aria-label={s.heading} className="flex flex-col gap-1">
              <h3 className="text-2xs uppercase tracking-wide text-muted-foreground">{SECTION_LABEL[s.heading] ?? s.heading}</h3>
              <div className="text-sm">
                <Markdown>{s.body}</Markdown>
              </div>
            </section>
          ))}
        </div>
      )}
      <TextFold>{fold}</TextFold>
    </>
  );
}
