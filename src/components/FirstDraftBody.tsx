"use client";

import { useMemo } from "react";
import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { type AmendmentDetail, type LeanInboxItem } from "@/lib/domain/activity";
import { SIGNED_ROLE_DOCS, WORKING_AGREEMENT_TITLE } from "@/lib/domain/sessions";
import { C4_LABEL, C4_VIEWS, readArchitecture, type C4View } from "@/lib/architecture";
import { roleHref } from "@/lib/scope";
import { useAppStatus } from "./StatusProvider";
import { useStatusFailure } from "./useStatusFailure";
import { AmendmentAnswers } from "./AmendmentAnswer";
import { AgreementTerms } from "./AgreementCard";
import { MermaidDiagram } from "./Markdown";
import Markdown from "./Markdown";
import RefText from "./RefText";

/** What each view shows, as its tile says it (board 1 of AFK-3531's design). */
const VIEW_SAYS: Record<C4View, (product: string) => string> = {
  context: (p) => `Who uses ${p} and what it talks to`,
  containers: (p) => `What ${p} runs and stores`,
  deployment: () => "Where each part runs",
};

/**
 * The held changes a Security standard's first draft keeps waiting
 * (AFK-5356): nothing is judged before the standard is accepted, so these
 * are why to accept it now.
 */
function HeldOnDraft({ held }: { held: AmendmentDetail["held"] }) {
  const one = held.length === 1;
  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-2xs uppercase tracking-wide text-muted-foreground">Waiting on it</h3>
      <ul className="flex flex-col gap-1 text-sm" aria-label="Held changes waiting on it">
        {held.map((h) => (
          <li key={h.ref + h.change}>
            <RefText text={`${h.ref}: ${h.change}`} />
          </li>
        ))}
      </ul>
      <p className="text-xs leading-normal text-muted-foreground">
        The Security lead judges nothing until the Security standard is accepted, so {one ? "this change waits" : "these changes wait"} on it. Accept, and the
        Security lead judges {one ? "it" : "them"} under it.
      </p>
    </div>
  );
}

/** What a first draft becomes once accepted, as its pane's last line says it. */
const ACCEPT_MAKES: Record<string, string> = {
  "Ops policy": "what sessions on it may touch, and when, which they act on from then on",
  "Security standard": "the rule the security lead and every delivery judge against",
  "Balance standard": "the rule the delivery lead orders upkeep by",
  "Quality register": "the targets every change to it is held to, which every Verify reads",
};

/**
 * A signed document's first draft in its Inbox pane (AFK-3547, P1 of
 * AFK-3531's plan). Text is reviewed here: the whole draft as Accept would
 * write it, with Accept, Change it… and Decline…. An Architecture is
 * reviewed full size on the Architect page, so its pane shows the three
 * views small, each opening the page at that view, with what the architect
 * read and found, and Review it in Accept's place (boards 1 and 4).
 */
export function FirstDraftBody({ item, a, onActed }: { item: Pick<LeanInboxItem, "product">; a: AmendmentDetail; onActed: () => void }) {
  const product = item.product!;
  const name = a.agreement ? WORKING_AGREEMENT_TITLE : (SIGNED_ROLE_DOCS[a.document] ?? "document");
  const nav = useAppStatus()?.nav;
  const statusFailure = useStatusFailure();
  const slug = nav?.clients.flatMap((c) => c.products).find((p) => p.id === product.id)?.slug;
  const architect = slug ? roleHref(slug, "architect") : null;

  if (a.document === "architect") {
    return (
      <>
        <Views content={a.newString} productName={product.name} href={architect} />
        {a.why.trim() && (
          <div className="text-sm">
            <Markdown>{a.why}</Markdown>
          </div>
        )}
        <div className="flex flex-col gap-3 border-t border-border pt-3">
          <p className="text-sm text-muted-foreground">
            Each view is drawn full size on the Architect page, where you accept it. Then it becomes {product.name}&apos;s Architecture: the architect
            checks the repos against it every week, and brings you any change of shape, drawn, before the work for it becomes todos.
          </p>
          <div className="max-sm:sticky max-sm:bottom-0 max-sm:-mx-4 max-sm:border-t max-sm:border-border max-sm:bg-background max-sm:px-4 max-sm:py-3">
            <AmendmentAnswers
              productId={product.id}
              productName={product.name}
              amendmentId={a.id}
              document={a.document}
              firstDraft
              // Until the nav answers there is no page to review it on, and never an Accept in its place (AFK-8508).
              review={architect ? { href: architect } : nav ? undefined : { href: null, failure: statusFailure }}
              onActed={onActed}
            />
          </div>
        </div>
      </>
    );
  }

  // A Working agreement's terms in words (AFK-2654, board 2), its text folded beneath.
  if (a.agreementCard) {
    const card = a.agreementCard;
    const why = card.read ? a.why.trim().split("\n").slice(1).join("\n").trim() : a.why.trim();
    return (
      <>
        <AgreementTerms
          card={card}
          fold={
            <pre aria-label={`${product.name}'s ${name}, as Accept would write it`} className="overflow-x-auto rounded-md border border-border bg-background px-3 py-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere">
              {a.newString}
            </pre>
          }
        />
        {why && (
          <div className="text-sm">
            <Markdown>{why}</Markdown>
          </div>
        )}
        <div className="flex flex-col gap-3 border-t border-border pt-3">
          <p className="text-sm text-muted-foreground">{card.accept}</p>
          <div className="max-sm:sticky max-sm:bottom-0 max-sm:-mx-4 max-sm:border-t max-sm:border-border max-sm:bg-background max-sm:px-4 max-sm:py-3">
            <AmendmentAnswers productId={product.id} productName={product.name} amendmentId={a.id} document={a.document} firstDraft onActed={onActed} />
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      <div className="flex flex-col gap-2 border-t border-border pt-3">
        <h3 className="text-2xs uppercase tracking-wide text-muted-foreground">What it would write</h3>
        <div
          role="group"
          aria-label={`${product.name}'s ${name}, as Accept would write it`}
          className="rounded-md border border-border bg-background px-3 py-2.5 text-sm"
        >
          <Markdown>{a.newString}</Markdown>
        </div>
      </div>
      {a.held.length > 0 && <HeldOnDraft held={a.held} />}
      {a.why.trim() && (
        <div className="text-sm">
          <Markdown>{a.why}</Markdown>
        </div>
      )}
      <div className="flex flex-col gap-3 border-t border-border pt-3">
        <p className="text-sm text-muted-foreground">
          Accept makes this {product.name}&apos;s {name}, signed by you: {ACCEPT_MAKES[name] ?? "what it is held to"}, until you accept a change.
        </p>
        <div className="max-sm:sticky max-sm:bottom-0 max-sm:-mx-4 max-sm:border-t max-sm:border-border max-sm:bg-background max-sm:px-4 max-sm:py-3">
          <AmendmentAnswers productId={product.id} productName={product.name} amendmentId={a.id} document={a.document} firstDraft onActed={onActed} />
        </div>
      </div>
    </>
  );
}

/**
 * The three views small (board 1), or as rows on a phone (board 4): each its
 * name, its count of parts and what it shows, opening the Architect page at
 * that view. Not zoomable: drawn whole to the tile's width, since the
 * Architect page is where it reads at full size.
 */
function Views({ content, productName, href }: { content: string; productName: string; href: string | null }) {
  const views = useMemo(() => readArchitecture(content), [content]);
  const drawn = C4_VIEWS.filter((v) => views.diagrams[v]);
  if (drawn.length === 0) return <p className="border-t border-border pt-3 text-sm text-muted-foreground">It draws no view in Mermaid&apos;s C4 syntax.</p>;
  return (
    <div className="flex flex-col gap-2 border-t border-border pt-3">
      <h3 className="text-2xs uppercase tracking-wide text-muted-foreground">The views</h3>
      <ul className="grid gap-2 sm:grid-cols-3 max-sm:divide-y max-sm:divide-border">
        {drawn.map((v) => {
          const diagram = views.diagrams[v]!;
          const count = diagram.elements.filter((e) => !e.type.endsWith("Boundary")).length;
          const parts = `${count} part${count === 1 ? "" : "s"}`;
          const body = (
            <>
              <div aria-hidden className="pointer-events-none h-24 shrink-0 overflow-hidden rounded border border-border bg-background p-1 max-sm:h-16 max-sm:w-24 [&_.mermaid-diagram]:!m-0 [&_.mermaid-diagram]:h-full [&_svg]:!h-full [&_svg]:!w-full [&_svg]:!max-w-none">
                <MermaidDiagram chart={diagram.source} className="block h-full w-full font-mono text-[6px]" />
              </div>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex items-baseline justify-between gap-2">
                  <span className="text-sm font-medium">{C4_LABEL[v]}</span>{" "}
                  <span className="font-mono text-2xs text-muted-foreground max-sm:hidden">{parts}</span>
                </span>{" "}
                <span className="text-xs text-muted-foreground">{VIEW_SAYS[v](productName)}</span>{" "}
                <span className="font-mono text-2xs text-muted-foreground sm:hidden">{parts}</span>
              </span>
              <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground sm:hidden" />
            </>
          );
          const cls = "flex gap-2 rounded-md p-2 sm:flex-col sm:border sm:border-border max-sm:items-center max-sm:py-3";
          return (
            <li key={v}>
              {href ? (
                // Named by the words it shows, as they read at its width, then where it opens (AFK-6858).
                <Link href={`${href}?view=${v}`} className={`${cls} hover:bg-muted`}>
                  {body}
                  <span className="sr-only">: open it on the Architect page</span>
                </Link>
              ) : (
                <div className={cls}>{body}</div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Where a version of a document reads (AFK-6983): its History at that version, in the same tab. */
function versionHref(docId: string, version: number): string {
  return `/docs/${encodeURIComponent(docId)}?history=${version}`;
}

/** *Read version 72 →*: a version's History, in the same tab. */
function ReadVersion({ docId, version }: { docId: string; version: number }) {
  return (
    <Link href={versionHref(docId, version)} className="whitespace-nowrap underline underline-offset-2 hover:text-foreground">
      Read version {version} →
    </Link>
  );
}

/**
 * A waiting rewrite in its Inbox pane and on its trust todo's page
 * (AFK-6983, *The rewrite pane* of AFK-6950's plan): the new text whole,
 * under the version it replaces with a link to that version, then the why,
 * the accept line and the three answers, pinned at the foot on a phone as a
 * first draft's are. Never the old text in red: that would be the whole
 * document. `why` is false on the trust todo's page, whose body it is.
 */
export function RewriteBody({
  item,
  a,
  onActed,
  why = true,
  answers = true,
}: {
  item: Pick<LeanInboxItem, "product">;
  a: AmendmentDetail;
  onActed: () => void;
  why?: boolean;
  /** Its answers, left to its set where it is answered with others (AFK-13045). */
  answers?: boolean;
}) {
  const product = item.product!;
  const name = SIGNED_ROLE_DOCS[a.document] ?? "document";
  const version = a.rewrites?.version;
  return (
    <>
      <div className="flex flex-col gap-2 border-t border-border pt-3">
        <h3 className="text-2xs uppercase tracking-wide text-muted-foreground">What it would write</h3>
        {version !== undefined && (
          <p className="text-sm text-muted-foreground">
            In place of version {version}, the whole of it. <ReadVersion docId={a.rewrites!.docId} version={version} />
          </p>
        )}
        <div
          role="group"
          aria-label={`${product.name}'s ${name}, as Accept would write it`}
          className="rounded-md border border-border bg-background px-3 py-2.5 text-sm"
        >
          <Markdown>{a.newString}</Markdown>
        </div>
      </div>
      {why && a.why.trim() && (
        <div className="text-sm">
          <Markdown>{a.why}</Markdown>
        </div>
      )}
      <div className="flex flex-col gap-3 border-t border-border pt-3">
        <p className="text-sm text-muted-foreground">
          Accept makes this text {product.name}&apos;s {name}
          {version !== undefined ? ` in place of version ${version}` : ""}, signed by you: {ACCEPT_MAKES[name] ?? "what it is held to"}, until you accept a change.
        </p>
        {answers && (
          <div className="max-sm:sticky max-sm:bottom-0 max-sm:-mx-4 max-sm:border-t max-sm:border-border max-sm:bg-background max-sm:px-4 max-sm:py-3">
            {/* Its answers are a first draft's, pinned at the foot on a phone. */}
            <AmendmentAnswers productId={product.id} productName={product.name} amendmentId={a.id} document={a.document} firstDraft onActed={onActed} />
          </div>
        )}
      </div>
    </>
  );
}

/**
 * A settled rewrite on its trust todo's page (AFK-6983): how it settled,
 * then, where it was accepted, the version it wrote in place of the one it
 * replaced, each linked; otherwise the text it would have written, folded.
 * Never a red and green diff.
 */
export function RewriteSettled({ a, settled }: { a: AmendmentDetail; settled: string }) {
  const name = SIGNED_ROLE_DOCS[a.document] ?? "document";
  const r = a.rewrites;
  return (
    <div className="flex flex-col gap-2 border-t border-border pt-3">
      <p className="text-xs text-muted-foreground">{settled}. It no longer waits for an answer.</p>
      {r && r.wrote !== null ? (
        <p className="text-sm">
          Rewrote the {name} as version {r.wrote}, in place of version {r.version}.{" "}
          <span className="text-muted-foreground">
            <ReadVersion docId={r.docId} version={r.version} /> <ReadVersion docId={r.docId} version={r.wrote} />
          </span>
        </p>
      ) : (
        <details className="group">
          <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1 text-sm text-muted-foreground hover:text-foreground lg:min-h-7">
            <ChevronRight className="size-4 transition-transform group-open:rotate-90" aria-hidden />
            What it would have written
          </summary>
          <div role="group" aria-label={`The ${name}, as it would have been written`} className="mt-2 rounded-md border border-border bg-background px-3 py-2.5 text-sm">
            <Markdown>{a.newString}</Markdown>
          </div>
        </details>
      )}
    </div>
  );
}
