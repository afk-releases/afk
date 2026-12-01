"use client";

import type { DocMeta } from "@/lib/domain/documents";
import type { ClientDetail } from "@/lib/domain/route-contracts";
import { isCompactViewport, useDetail, useDoc } from "@/lib/client-data";
import Loading from "./Loading";
import PageHeader from "./PageHeader";
import { DrillInRow, useHrefWithout } from "./BackControl";
import DocTree from "./DocTree";
import { useOwnedDesigns } from "./AttachedDesigns";
import TabTitle, { TAB_RANK } from "./TabTitle";
import { clearDocView, DOC_VIEW_KEYS, useDocBack } from "./DocHistory";

/**
 * Docs at a product's or a client's scope (AFK-834): `/p/<slug>/docs` and
 * `/c/<slug>/docs`, the doc tree that was the product page's Docs tab and
 * the client page's tree. Under nothing, as Backlog is, so no crumb: the
 * sidebar's switcher says whose docs these are.
 *
 * `?doc=` is the open document, so `docOwnerHref` lands a doc: link on it.
 * A product's tree renders any owner's document inline, as its tab did —
 * a cross-altitude read without leaving the page. A client's sends a
 * document owned elsewhere to its own page, as the client page did.
 *
 * The designs the product or client owns sit under the tree (AFK-927), so
 * one published at that altitude is found without its link.
 */
export default function DocsView({ owner }: { owner: { kind: "product" | "client"; id: string } }) {
  const id = encodeURIComponent(owner.id);
  // The client's read already carries its tree; a product's tree is read on
  // its own (AFK-724), since its Overview's read carries only the count.
  const { data, failure } = useDetail<{ docs: DocMeta[] } | ClientDetail>(
    owner.kind === "product" ? `/api/products/${id}/docs` : `/api/clients/${id}`,
  );
  const docs = data ? ("client" in data ? data.client.docs : data.docs) : null;
  const { designs, failure: designsFailure } = useOwnedDesigns(owner.kind === "product" ? { product: owner.id } : { client: owner.id });
  // A link to a document that is gone takes its History and version with it.
  const { doc, docLoading, docFailure, docGone, selectedDocId, setSelectedDocId } = useDoc(
    owner.kind === "client" ? { owner: { key: "clientId", id: owner.id }, onGone: clearDocView } : { onGone: clearDocView },
  );
  const listHref = useHrefWithout("doc", ...DOC_VIEW_KEYS);
  // On a phone a document's History and a version are pages of their own, each with its own way back.
  const docBack = useDocBack(doc?.title ?? null);

  // Below `lg` a document is a screen you drill into, so opening one is a
  // navigation Back can undo. Beside the tree it is only a selection, and
  // pushing there would fill history with every click.
  function selectDoc(docId: string | null) {
    // What the last document showed — its History, a version — isn't the next one's.
    if (docId !== selectedDocId) clearDocView();
    if (docId === null) {
      setSelectedDocId(null);
      return;
    }
    setSelectedDocId(docId, isCompactViewport() ? "push" : "replace");
  }

  const drilledIn = selectedDocId !== null;
  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Below `lg` a document takes the screen, and its own back row says
          where it goes: the header would be a second title above it. */}
      {doc && doc.id === selectedDocId && <TabTitle selected={doc.title} rank={TAB_RANK.doc} />}
      <div className={drilledIn ? "max-lg:hidden" : ""}>
        <PageHeader
          title="Docs"
          meta={
            docs &&
            docs.length + designs.length > 0 && (
              <span className="text-xs text-muted-foreground max-lg:hidden">
                {[
                  docs.length > 0 && `${docs.length} doc${docs.length === 1 ? "" : "s"}`,
                  designs.length > 0 && `${designs.length} design${designs.length === 1 ? "" : "s"}`,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            )
          }
        />
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {!docs ? (
          <Loading className="p-4" failure={failure} name="Docs" />
        ) : (
          <DocTree
            docs={docs}
            designs={designs}
            designsFailure={designsFailure}
            empty={
              owner.kind === "product"
                ? "No docs yet — this product's documentation, and it is canonical: what is written here is always safe to believe. Sessions write it as they work."
                : "No docs yet — this client's own, separate from product docs: engagement notes, agreements, anything cross-product. Ask an exploration to write some."
            }
            doc={doc}
            docLoading={docLoading}
            docFailure={docFailure}
            docGone={docGone}
            selectedDocId={selectedDocId}
            onSelect={selectDoc}
            drilledIn={drilledIn}
            back={
              docBack ? (
                <DrillInRow label={docBack.label} href={docBack.href} onUp={docBack.onUp} />
              ) : (
                <DrillInRow
                  label="Docs"
                  href={listHref}
                  onUp={() => {
                    clearDocView();
                    setSelectedDocId(null, "push");
                  }}
                />
              )
            }
          />
        )}
      </div>
    </div>
  );
}
