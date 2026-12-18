"use client";

import Link from "next/link";
import { TriangleAlert } from "lucide-react";
import type { ArtefactSource, DocWithWriter } from "@/lib/domain/documents";

/**
 * An artefact's facts under its byline ([the design](design:7e6981a1-530a-4296-b9fc-05faf21c1ff9@3),
 * `artefact-source-changed.html`): for now its Drawn from row alone
 * (AFK-14485), the tree documents its newest version drew on, one to a line.
 * A source that has moved on since is marked in the warning colour with a
 * triangle, so it reads without colour too, giving both versions. Nothing
 * where the artefact names no sources, and nothing on paper, which goes
 * outside afk. At desk each row is its label beside its line; on a phone the
 * label sits over it.
 */
export default function ArtefactFacts({ doc, onNavigateDoc }: { doc: DocWithWriter; onNavigateDoc?: (id: string) => void }) {
  const sources = doc.artefact ? (doc.sources ?? []) : [];
  if (sources.length === 0) return null;
  return (
    <dl className="mb-4 rounded-md border border-border text-xs print:hidden">
      <div className="flex flex-col gap-1 px-3 py-2 lg:flex-row lg:gap-3">
        <dt className="text-muted-foreground lg:w-28 lg:shrink-0">Drawn from</dt>
        <dd className="min-w-0">
          <ul className="flex flex-col gap-1">
            {sources.map((s, i) => (
              <li key={s.id || `hidden-${i}`}>
                <SourceName source={s} onNavigateDoc={onNavigateDoc} />
                <SourceMark source={s} />
              </li>
            ))}
          </ul>
        </dd>
      </div>
    </dl>
  );
}

/** A source's title, linked to it: in this view where it is in the product's tree, by the resolver where it is the client's. */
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

/** What has become of a source since the version drew on it: changed, deleted, or nothing to say. */
function SourceMark({ source: s }: { source: ArtefactSource }) {
  if (s.now === null) {
    return (
      <>
        {" "}
        <span className="text-warning">Deleted since this version drew on version {s.version}.</span>
      </>
    );
  }
  if (s.now <= s.version) return null;
  return (
    <>
      {" "}
      <span className="inline-flex items-baseline gap-1 text-warning">
        <TriangleAlert aria-hidden className="size-3.5 shrink-0 self-center" />
        Changed since: this version drew on version {s.version}, and it is at version {s.now} now.
      </span>
    </>
  );
}
