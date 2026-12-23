"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { TriangleAlert } from "lucide-react";
import { sourceMovedOn, type ArtefactSource, type DocWithWriter } from "@/lib/domain/documents";
import { ReviewFact } from "./ArtefactReview";
import { ConfluenceFact, PageReadFact, PublishRefusal, publishOf, type ArtefactPublishView } from "./ArtefactPublish";
import { ConfluenceEditFact } from "./ArtefactConfluenceEdit";
import { useDetail } from "@/lib/client-data";

/**
 * An artefact's facts under its byline ([the design](design:7e6981a1-530a-4296-b9fc-05faf21c1ff9@3)):
 * its Review row (AFK-14486), which version was sent for review; its
 * Confluence row (AFK-14487), where it goes or was published, under the
 * refusal of its newest publish where there is one; its Confluence edit
 * row (AFK-14492), an edit someone made there that a refusal read; its
 * Merge row (AFK-14937), a page someone made by hand that a person's Merge
 * first read, until afk writes it; and its
 * Drawn from row (AFK-14485, `artefact-source-changed.html`), the tree
 * documents and the product's role documents (AFK-14942) its newest
 * version drew on, one to a line. A source that has
 * moved on since is marked in the warning colour with a triangle, so it
 * reads without colour too, giving both versions; Drawn from is left out
 * where the artefact names no sources. Nothing on paper, which goes outside
 * afk. At desk each row is its label beside its line; on a phone the label
 * sits over it.
 */
export default function ArtefactFacts({ doc, onNavigateDoc }: { doc: DocWithWriter; onNavigateDoc?: (id: string) => void }) {
  if (!doc.artefact) return null;
  return <Facts doc={doc} onNavigateDoc={onNavigateDoc} />;
}

function Facts({ doc, onNavigateDoc }: { doc: DocWithWriter; onNavigateDoc?: (id: string) => void }) {
  const publishing = useDetail<ArtefactPublishView>(publishOf(doc.id), { pollMs: null }).data;
  const edit = publishing?.edit;
  const pageRead = publishing?.pageRead;
  const sources = doc.sources ?? [];
  return (
    <>
      <PublishRefusal docId={doc.id} />
      <dl className="mb-4 divide-y divide-border rounded-md border border-border text-xs print:hidden">
        <Fact label="Review">
          <ReviewFact docId={doc.id} />
        </Fact>
        <Fact label="Confluence">
          <ConfluenceFact docId={doc.id} />
        </Fact>
        {edit && doc.productId && (
          <Fact label="Confluence edit">
            <ConfluenceEditFact docId={doc.id} productId={doc.productId} edit={edit} />
          </Fact>
        )}
        {pageRead && (
          <Fact label="Merge">
            <PageReadFact docId={doc.id} read={pageRead} />
          </Fact>
        )}
        {sources.length > 0 && (
          <Fact label="Drawn from">
            <ul className="flex flex-col gap-1">
              {sources.map((s, i) => (
                <li key={s.id || `hidden-${i}`}>
                  <SourceName source={s} onNavigateDoc={onNavigateDoc} />
                  <SourceMark source={s} />
                </li>
              ))}
            </ul>
          </Fact>
        )}
      </dl>
    </>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1 px-3 py-2 lg:flex-row lg:gap-3">
      <dt className="text-muted-foreground lg:w-28 lg:shrink-0">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  );
}

/** A source's title, linked to it: in this view where it is the product's, a role's among them, by the resolver where it is the client's. */
function SourceName({ source: s, onNavigateDoc }: { source: ArtefactSource; onNavigateDoc?: (id: string) => void }) {
  if (s.hidden) return <span className="text-muted-foreground">A document of the client&rsquo;s you can&rsquo;t open</span>;
  if (s.now === null) return <span>{s.title}</span>;
  const className = "underline underline-offset-2 hover:text-foreground";
  if (s.productId && onNavigateDoc) {
    return (
      <a
        href={`#doc-${s.id}`}
        className={className}
        onClick={(e) => {
          e.preventDefault();
          onNavigateDoc(s.id);
        }}
      >
        {s.title}
      </a>
    );
  }
  return (
    <Link href={`/docs/${encodeURIComponent(s.id)}`} className={className}>
      {s.title}
    </Link>
  );
}

/** What has become of a source since the version drew on it: changed or deleted, each with the triangle so it reads without colour too (AFK-14973), or nothing to say. */
function SourceMark({ source: s }: { source: ArtefactSource }) {
  if (s.now === null) return <Moved>Deleted since this version drew on version {s.version}.</Moved>;
  if (!sourceMovedOn(s)) return null;
  return (
    <Moved>
      Changed since: this version drew on version {s.version}, and it is at version {s.now} now.
    </Moved>
  );
}

function Moved({ children }: { children: ReactNode }) {
  return (
    <>
      {" "}
      <span className="inline-flex items-baseline gap-1 text-warning">
        <TriangleAlert aria-hidden className="size-3.5 shrink-0 self-center" />
        {children}
      </span>
    </>
  );
}
