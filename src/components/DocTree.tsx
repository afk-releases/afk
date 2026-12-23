"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronRight, TriangleAlert } from "lucide-react";
import type { DocMeta, DocWithWriter } from "@/lib/domain/documents";
import type { DesignCard } from "@/lib/design-ref";
import { docTree, folderPaths, type DocFolder } from "@/lib/doc-tree";
import { useSplitter } from "./Splitter";
import Loading, { ReadFailed } from "./Loading";
import ArtefactFacts from "./ArtefactFacts";
import DocByline, { DocDescription } from "./DocByline";
import { DocTabs } from "./DocHistory";
import { SendForReviewPress } from "./ArtefactReview";
import { PublishPress } from "./ArtefactPublish";
import AttachedDesigns from "./AttachedDesigns";
import { DOC_GONE } from "@/lib/doc-words";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar";

/**
 * The tree column's splitter: narrower than the session pane, and its own key.
 * 320px gives a description room under each title (AFK-1970). The key moved
 * from `afk.productDocsWidth` when it did, so every reader starts at 320 once
 * and may narrow it again; taking the larger of a stored width and 320 would
 * have undone a narrower choice at every visit.
 */
const SPLITTER = {
  axis: "x",
  side: "start",
  min: 180,
  max: 420,
  initial: 320,
  storageKey: "afk.docsTreeWidth",
  // The pane's 360px, and the 1px the divider's hairline takes (AFK-8427).
  otherMin: 361,
  label: "Resize the docs tree",
} as const;

/**
 * A document's row, title over description (AFK-1970). At desk each is one
 * line, cut. Below `lg` the row is a card's row with a chevron, and the title
 * yields last: it wraps to two lines before it is cut, and the description
 * takes what is left of three, one line under a two-line title and two under
 * a one-line title.
 */
const DOC_ROW = "h-auto min-h-11 py-2 max-lg:gap-3 max-lg:rounded-none max-lg:px-3.5 max-lg:py-3 lg:h-auto lg:min-h-7 lg:py-1";

const CLAMP = { 1: "line-clamp-1", 2: "line-clamp-2" } as const;

/** The tree's list, and the Artefacts section's: below `lg` a card, its rows divided as a list's are. */
const TREE_LIST = "max-lg:divide-y max-lg:divide-border max-lg:overflow-hidden max-lg:rounded-lg max-lg:border max-lg:border-border";

/** Each tree level's row padding: a desk row's, and a card's row's below `lg`. */
const ROW_PAD = "[--row-pad:0.5rem] max-lg:[--row-pad:0.875rem]";

/**
 * A row's inset at its depth: each level 20px past the row's own padding
 * (`--row-pad`), so a document's title lines up with the folder names beside
 * it, past the twisty's 16px box and its 4px gap.
 */
const inset = (depth: number) => ({ paddingLeft: `calc(var(--row-pad) + ${depth * 20}px)` });

/** A document's row in the tree, or in the Artefacts section, at its depth. */
function DocRow({ doc, depth, active, onSelect }: { doc: DocMeta; depth: number; active: boolean; onSelect: (id: string) => void }) {
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        size="sm"
        isActive={active}
        onClick={() => onSelect(doc.id)}
        data-doc-id={doc.id}
        className={`${DOC_ROW} ${ROW_PAD}`}
        style={inset(depth)}
      >
        <DocRowText title={doc.title} description={doc.description} sourcesChanged={!!doc.sourcesChanged} />
        <ChevronRight aria-hidden className="text-muted-foreground lg:hidden" />
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

/**
 * A product's artefacts under the tree (AFK-14482), each a row as a tree
 * document's is, in no folder; nothing where the product holds none.
 */
function ArtefactsSection({ artefacts, selectedDocId, onSelect }: { artefacts: DocMeta[]; selectedDocId: string | null; onSelect: (id: string) => void }) {
  if (artefacts.length === 0) return null;
  return (
    <section aria-label="Artefacts" className="mt-4 flex flex-col gap-1.5 max-lg:mt-6">
      <h2 className="px-2 text-xs text-muted-foreground max-lg:text-sm">Artefacts</h2>
      <SidebarMenu className={TREE_LIST}>
        {artefacts.map((d) => <DocRow key={d.id} doc={d} depth={0} active={d.id === selectedDocId} onSelect={onSelect} />)}
      </SidebarMenu>
    </section>
  );
}

/**
 * A row's title over its second line: the description, led on an artefact
 * whose sources have changed by the *Sources changed* mark (AFK-14943), in
 * the warning colour with the triangle *Drawn from* uses, so it reads
 * without colour. It leads the second line rather than following the title,
 * which a narrow tree column cuts.
 */
function DocRowText({ title, description, sourcesChanged = false }: { title: string; description: string; sourcesChanged?: boolean }) {
  const titleRef = useRef<HTMLSpanElement>(null);
  // How many lines the title takes, measured: only a rendered title knows
  // whether it wrapped, and the description fills what it leaves.
  const [titleLines, setTitleLines] = useState(1);
  useLayoutEffect(() => {
    const el = titleRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const line = parseFloat(getComputedStyle(el).lineHeight);
      if (line > 0) setTitleLines(Math.max(1, Math.round(el.getBoundingClientRect().height / line)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return (
    <span className="flex min-w-0 flex-1 flex-col gap-0.5 whitespace-normal">
      <span ref={titleRef} className="line-clamp-2 text-[15px] leading-snug lg:line-clamp-1 lg:text-xs lg:leading-4">
        {title}
      </span>
      {(description || sourcesChanged) && (
        <span
          className={`${CLAMP[titleLines >= 2 ? 1 : 2]} text-[13px] leading-snug text-muted-foreground lg:line-clamp-1 lg:text-2xs lg:leading-4`}
        >
          {sourcesChanged && (
            <span className="inline-flex items-baseline gap-1 text-warning">
              <TriangleAlert aria-hidden className="size-3.5 shrink-0 self-center lg:size-3" />
              Sources changed
            </span>
          )}
          {sourcesChanged && description && " · "}
          {description}
        </span>
      )}
    </span>
  );
}

/**
 * A product's or a client's document tree beside the document it opens —
 * Docs at that scope (AFK-834), and only that. It carries no built-in pages:
 * Overview is a sidebar item of its own, so the tree is documents, with the
 * designs the same owner holds under them (AFK-927): each opens its own
 * design page rather than the viewer, as a todo's Designs do.
 *
 * A product's artefacts (AFK-14482) sit between the two, in a section of
 * their own: documents written for readers outside afk, kept apart from the
 * tree, in no folder.
 *
 * Below `lg` there is room for one column, so the tree *is* the screen and a
 * document drills into it — the same move a todo makes on Todos, with the
 * same way back.
 *
 * Folders nest, one row for each part of a path, and every one starts closed
 * (AFK-1975). The folders above the selected document open, however it was
 * selected, and stay as the reader leaves them: nothing here closes a folder
 * but the reader, and which are open is not remembered between visits.
 */
export default function DocTree({
  docs, artefacts = [],
  designs = [],
  designsFailure = null,
  empty,
  doc,
  docLoading,
  docFailure = null,
  docGone = false,
  selectedDocId,
  onSelect,
  drilledIn,
  back,
}: {
  /** The tree, and a product's artefacts, listed under it and above the designs. */
  docs: DocMeta[]; artefacts?: DocMeta[];
  /** The designs the same owner holds, listed under the documents. */
  designs?: DesignCard[];
  /** Why the designs couldn't be read, in failureLine's words, so the tree claims none (AFK-8509). */
  designsFailure?: string | null;
  /** What the tree says when there is nothing in it: whose docs these are, and what they are for. */
  empty: string;
  /** The open document's content, once fetched. */
  doc: DocWithWriter | null;
  /** A doc is selected and its content has not arrived yet. */
  docLoading: boolean;
  /** Why the selected doc's first load failed, where it did (AFK-4652). */
  docFailure?: string | null;
  /** The link named a document that is gone, or one the reader can't read, and nothing else is picked yet (AFK-7208). */
  docGone?: boolean;
  selectedDocId: string | null;
  onSelect: (id: string | null) => void;
  /** Below `lg`, whether the viewer is the screen rather than the tree. */
  drilledIn: boolean;
  /** Below `lg`, the drilled-in document's way back to the tree (`DrillInRow`). */
  back: ReactNode;
}) {
  const { size: width, panelRef, separator } = useSplitter(SPLITTER);
  const viewerRef = useRef<HTMLDivElement>(null);
  const tree = useMemo(() => docTree(docs), [docs]);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  // The document whose folders were last opened for it, so a re-read of the
  // list doesn't reopen a folder the reader has since closed.
  const [revealed, setRevealed] = useState<string | null>(null);

  // A newly opened doc starts at the top, not the previous one's offset.
  useEffect(() => {
    viewerRef.current?.scrollTo(0, 0);
  }, [selectedDocId]);

  // Open the folders above a newly selected document: from a `?doc=` link, a
  // `doc:` link inside another document, or the tree itself, where they are
  // open already. Adjusted while rendering, as React has state follow a prop.
  const selected = selectedDocId === null ? undefined : [...docs, ...artefacts].find((d) => d.id === selectedDocId);
  if (selected && revealed !== selected.id) {
    setRevealed(selected.id);
    const above = folderPaths(selected.folder);
    if (above.some((path) => !open.has(path))) setOpen(new Set([...open, ...above]));
  }

  // Then bring its row into view, where it sits below or above the fold.
  useEffect(() => {
    if (!revealed) return;
    const rows = panelRef.current?.querySelectorAll<HTMLElement>("[data-doc-id]") ?? [];
    const row = [...rows].find((el) => el.dataset.docId === revealed);
    row?.scrollIntoView?.({ block: "nearest" });
  }, [revealed, panelRef]);

  function toggle(path: string) {
    setOpen((was) => {
      const next = new Set(was);
      if (!next.delete(path)) next.add(path);
      return next;
    });
  }


  function folderItems(folder: DocFolder, depth: number): ReactNode[] {
    return [
      ...folder.folders.map((sub) => {
        const isOpen = open.has(sub.path);
        // A folder is an item of the tree's list holding a list of its own,
        // so a screen reader hears the nesting (Q8, AFK-2052). Its row is a
        // button that only folds it, since a folder has no page.
        return (
          <SidebarMenuItem key={`folder:${sub.path}`}>
            <SidebarMenuButton
              size="sm"
              aria-expanded={isOpen}
              onClick={() => toggle(sub.path)}
              className={`gap-1 max-lg:rounded-none max-lg:pr-3.5 max-lg:text-[15px] ${ROW_PAD}`}
              style={inset(depth)}
            >
              <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground">
                <ChevronRight
                  aria-hidden
                  className={`size-3.5! transition-transform duration-150 motion-reduce:transition-none ${isOpen ? "rotate-90" : ""}`}
                />
              </span>
              {/* Named by its words, "architecture 78 documents": the word after the count is for a screen reader alone (AFK-6858). */}
              <span className="min-w-0 flex-1 truncate">{sub.name}</span>{" "}
              <span className="shrink-0 text-2xs text-muted-foreground tabular-nums max-lg:text-[13px]">
                {sub.count}{" "}
                <span className="sr-only">{sub.count === 1 ? "document" : "documents"}</span>
              </span>
            </SidebarMenuButton>
            {isOpen && (
              <SidebarMenu className="max-lg:divide-y max-lg:divide-border max-lg:border-t max-lg:border-border">
                {folderItems(sub, depth + 1)}
              </SidebarMenu>
            )}
          </SidebarMenuItem>
        );
      }),
      ...folder.docs.map((d) => <DocRow key={d.id} doc={d} depth={depth + 1} active={d.id === selectedDocId} onSelect={onSelect} />),
    ];
  }

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      <div
        ref={panelRef}
        style={{ "--docs-tree-w": `${width}px` } as React.CSSProperties}
        className={`min-w-0 shrink-0 overflow-y-auto p-2 max-lg:p-4 lg:w-[var(--docs-tree-w)] ${
          drilledIn ? "hidden lg:block" : "w-full"
        }`}
      >
        {/* On a phone the tree is the screen once the link drops, so it says why it shows. */}
        {docGone && <p className="mb-3 px-2 text-sm text-muted-foreground lg:hidden">{DOC_GONE}</p>}
        {docs.length === 0 ? (
          <p className="px-2 text-xs text-muted-foreground">{empty}</p>
        ) : (
          // Below `lg` the tree is a card, its rows divided as a list's are.
          <SidebarMenu className={TREE_LIST}>
            {folderItems(tree, 0)}
          </SidebarMenu>
        )}
        <ArtefactsSection artefacts={artefacts} selectedDocId={selectedDocId} onSelect={onSelect} />
        {designs.length > 0 && (
          <section aria-label="Designs" className="mt-4 flex flex-col gap-1.5 px-2">
            <h2 className="text-xs text-muted-foreground">Designs</h2>
            <AttachedDesigns designs={designs} />
          </section>
        )}
        {/* Where the designs would go, with no head of their own (AFK-8509). */}
        {designsFailure !== null && <ReadFailed failure={designsFailure} name="The designs" className="mt-4 px-2 text-xs" />}
      </div>

      {separator}

      <div
        className={`min-w-0 flex-1 flex-col overflow-hidden lg:flex ${
          drilledIn ? "flex" : "hidden"
        }`}
      >
        {/* The way back, above the document — the one drill-in idiom. */}
        {back}
        <div
          ref={viewerRef}
          className="min-w-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]"
        >
          {doc ? (
            <OpenDoc doc={doc} onSelect={onSelect} />
          ) : docLoading ? (
            <Loading failure={docFailure} name="This document" className="mx-auto max-w-3xl px-4 py-6 lg:px-6" />
          ) : (
            <p className="mx-auto max-w-3xl px-4 py-6 text-sm text-muted-foreground lg:px-6">
              {docGone
                ? DOC_GONE
                : docs.length + artefacts.length > 0
                ? "Pick a document from the tree."
                : designs.length > 0
                  ? "No docs yet — open a design from the list."
                  : designsFailure !== null
                    ? "No docs yet."
                    : "Nothing to read yet."}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

/** The open document in the viewer: its head, byline, an artefact's facts (AFK-14485) and its tabs. */
function OpenDoc({ doc, onSelect }: { doc: DocWithWriter; onSelect: (id: string) => void }) {
  return (
    <article className="mx-auto max-w-3xl px-4 py-6 lg:px-6">
      <DocTabs
        doc={doc}
        onNavigateDoc={onSelect}
        head={
          <>
            <h1 className="text-xl font-semibold">{doc.title}</h1>
            <DocDescription doc={doc} />
          </>
        }
        byline={<p className="text-xs text-muted-foreground"><DocByline doc={doc} /></p>}
        presses={
          doc.artefact && doc.productId ? (
            <>
              <SendForReviewPress docId={doc.id} productId={doc.productId} />
              <PublishPress docId={doc.id} productId={doc.productId} at={doc.updatedAt} />
            </>
          ) : undefined
        }
        facts={<ArtefactFacts doc={doc} onNavigateDoc={onSelect} />}
      />
    </article>
  );
}
