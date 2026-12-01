"use client";

import { useEffect, useState } from "react";
import { classifyAttachment } from "@/lib/attachments";
import { assetHref, assetMetaHref, readableSize, type AssetRef } from "@/lib/assets";
import { ImageViewer } from "./ImageViewer";
import { ReadFailed } from "./Loading";
import { attemptSignal, failureLine, readReply, useAgainWhile } from "@/lib/client-data";

/**
 * What an `asset:<id>` reference draws, wherever markdown is rendered.
 *
 * **The stored media type decides, never the syntax.** `![x](asset:id)` and
 * `[x](asset:id)` reach exactly this component and render identically — an
 * agent writing either form is right — which is why the kind is resolved from
 * a metadata request rather than guessed from the alt text's extension:
 * `classifyAttachment` cannot recognise an image from a filename alone, by
 * design.
 *
 * The metadata response is immutable (an asset is written once), so it is
 * cached per id for the life of the page. Nothing is drawn until it resolves
 * and there is no skeleton: the paragraph below reflows once, on a local
 * route, once per image per browser. A read that fails otherwise than by a
 * 404 draws why, in `failureLine`'s words, where the image or chip would
 * stand, and reads again while mounted, one try at a time and backing off to
 * the minute (`useAgainWhile`, AFK-8509, AFK-9351), since a blank once a read has failed reads as
 * nothing there.
 *
 * Every state carries `data-asset` (an image on the button it sits in), which
 * is what the todo body's click-to-edit handler looks for — one click must open the preview or the
 * download, not the editor underneath it.
 */

/**
 * Resolutions, kept for the life of the page. `asset: null` means no such
 * asset; a `failure` is a blip, which is never cached and never drawn as
 * missing.
 */
const cache = new Map<string, Promise<{ asset: AssetRef | null } | { failure: string }>>();

function loadAsset(id: string): Promise<{ asset: AssetRef | null } | { failure: string }> {
  const held = cache.get(id);
  if (held) return held;
  // Shared by every reader of the key, so no reader's clean-up aborts it;
  // the deadline alone ends one that never answers (AFK-9351).
  const { signal, end } = attemptSignal();
  const pending = (async () => {
    try {
      const res = await fetch(assetMetaHref(id), { signal });
      if (res.status === 404) return { asset: null };
      const reply = await readReply<AssetRef>(res);
      if (reply.ok) return { asset: reply.data };
      cache.delete(id);
      return { failure: reply.line };
    } catch (e) {
      // A blip is not a verdict: forget it, so the next read asks again.
      // Only a real 404 is cached as "there is nothing here".
      cache.delete(id);
      return { failure: await failureLine(e) };
    } finally {
      end();
    }
  })();
  cache.set(id, pending);
  return pending;
}

function useAsset(id: string): { asset: AssetRef | null; resolved: boolean; failure: string | null } {
  const [state, setState] = useState<{ id: string; asset: AssetRef | null; resolved: boolean; failure: string | null }>({
    id,
    asset: null,
    resolved: false,
    failure: null,
  });
  const mine = state.id === id ? state : { id, asset: null, resolved: false, failure: null };
  const { tries, reading } = useAgainWhile(mine.failure !== null, id);
  useEffect(() => {
    let cancelled = false;
    void reading(loadAsset(id)).then((got) => {
      if (cancelled) return;
      // A blip is drawn as why, never as "missing", which only a 404 may say (AFK-192).
      setState("failure" in got ? { id, asset: null, resolved: false, failure: got.failure } : { id, asset: got.asset, resolved: true, failure: null });
    });
    return () => {
      cancelled = true;
    };
  }, [id, tries, reading]);
  return mine;
}

export default function AssetReference({ id, label }: { id: string; label?: string }) {
  const { asset, resolved, failure } = useAsset(id);
  const [preview, setPreview] = useState(false);

  // Named *This file* rather than by its label, which an author may word as *here*.
  // `data-asset` keeps a click on it from opening the body's editor.
  if (failure !== null) {
    return (
      <span data-asset>
        <ReadFailed inline failure={failure} name="This file" />
      </span>
    );
  }
  if (!resolved) return null;
  if (!asset) return <MissingAsset name={label || "This file"} />;

  const alt = label || asset.name;
  if (classifyAttachment(asset.mediaType, asset.name) === "image") {
    return (
      <>
        {/* A button, so Tab reaches the image and Enter or Space opens it; it is
            named by the alt and draws nothing of its own (AFK-5021). */}
        <button
          type="button"
          data-asset
          aria-haspopup="dialog"
          onClick={() => setPreview(true)}
          className="asset-image outline-hidden focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          {/* eslint-disable-next-line @next/next/no-img-element -- a store-backed asset, not a static import */}
          <img src={assetHref(asset.id)} alt={alt} />
        </button>
        <ImageViewer
          src={assetHref(asset.id)}
          alt={alt}
          open={preview}
          onClose={() => setPreview(false)}
        />
      </>
    );
  }
  return <FileChip asset={asset} />;
}

/* Geometry and colour both live in `.prose-doc .asset-chip` (globals.css)
   rather than in classes here: a chip is an `<a>`, and `.prose-doc a` — mauve
   and underlined — outranks any Tailwind utility this element could carry. */
/**
 * A file that is not an image: a chip at prose scale rather than the
 * composer's 24px tray size, whose click hands the file over the way a sent
 * composer chip does. There is no preview for a PDF and none is added.
 *
 * Both glyphs and the size never shrink; only the name truncates.
 */
function FileChip({ asset }: { asset: AssetRef }) {
  return (
    <a
      data-asset
      href={assetHref(asset.id, true)}
      title={`${asset.name} — download`}
      className="asset-chip"
    >
      <DocumentGlyph />
      <span className="min-w-0 truncate">{asset.name}</span>
      <span className="shrink-0 text-muted-foreground">{readableSize(asset.size)}</span>
      <DownloadGlyph />
    </a>
  );
}

/**
 * The one broken state, and it serves images and files alike so that there
 * are not two. Deliberately not destructive-red: a missing file is a fact,
 * not something you did.
 */
function MissingAsset({ name }: { name: string }) {
  return (
    <span data-asset className="asset-chip asset-chip-missing">
      <DocumentGlyph />
      <span className="min-w-0 truncate">{name} — file not found</span>
    </span>
  );
}

function DocumentGlyph() {
  return (
    <svg
      className="size-4 shrink-0 text-muted-foreground"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <path d="M14 2v6h6" />
    </svg>
  );
}

function DownloadGlyph() {
  return (
    <svg
      className="size-4 shrink-0 text-muted-foreground"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M12 3v12M7 11l5 5 5-5M5 21h14" />
    </svg>
  );
}
