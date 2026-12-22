"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  classifyAttachment,
  isSupportedAttachment,
  officeSizeRefusal,
  unsupportedTypesMessage,
  type AttachmentRef,
  type AttachmentUpload,
} from "@/lib/attachments";
import { readDraftFiles, writeDraftFiles } from "@/lib/drafts";

/* The composer's attachment half, shared by the live composer in
   SessionPanel and the new-session one in SessionChrome. Styled after the
   VSCode extension's pill (24px tall, 4px radius, 12px thumbnail, filename,
   W×H meta, hover ✕) — see the *VSCode chat parity* document. */

/** A file the composer is holding, not yet sent. */
export interface AttachmentDraft extends AttachmentUpload {
  /** stable key for the list; nothing outside this module reads it */
  key: string;
  /** `data:` URL, for the thumbnail and the preview — images only */
  dataUrl: string | null;
}

/** `data:image/png;base64,AAA` → the base64 half. */
function base64Of(dataUrl: string): string {
  return dataUrl.slice(dataUrl.indexOf(",") + 1);
}

function readFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

let nextKey = 0;

/** Why a Word, Excel or PowerPoint file past what the hub reads never leaves the browser (AFK-14763), or null where it may. */
function tooBigWords(file: File, mediaType: string): string | null {
  return classifyAttachment(mediaType, file.name) === "office" ? officeSizeRefusal(file.name, file.size) : null;
}

/** The composer's line on the files it turned away, or null where it took them all. */
function turnedAwayWords(unsupported: string[], tooBig: string[]): string | null {
  const said = unsupported.length > 0 ? [unsupportedTypesMessage(unsupported), ...tooBig] : tooBig;
  return said.length > 0 ? said.join(" ") : null;
}

/**
 * The composer's attachment state: what is held, what was turned away, and
 * the three ways a file gets in (the `+` menu, a paste, a drop).
 *
 * Classification happens here, before anything is uploaded, so an unsupported
 * file never leaves the browser — and the same `classifyAttachment` runs again
 * on the server, so nothing gets in behind this either.
 */
export function useAttachments(draftKey: string | null = null) {
  const [drafts, setDrafts] = useState<AttachmentDraft[]>([]);
  const [error, setError] = useState<string | null>(null);

  /**
   * Kept with the composer's draft (AFK-3092), in IndexedDB under the same
   * key. What was kept arrives after mount, asynchronously, so it fills the
   * tray only where no file has been added or removed since; and only a
   * person's add or remove writes, so `clear` after a send leaves the clearing
   * of what was kept to the send's caller (`clearDraft`).
   */
  const touched = useRef(false);
  const dirty = useRef(false);
  useEffect(() => {
    touched.current = false;
    if (!draftKey) return;
    let live = true;
    void readDraftFiles(draftKey).then((kept) => {
      if (!live || touched.current || kept.length === 0) return;
      setDrafts(kept.map((f) => ({ ...f, key: `a${nextKey++}` })));
    });
    return () => {
      live = false;
    };
  }, [draftKey]);
  useEffect(() => {
    if (!dirty.current || !draftKey) return;
    dirty.current = false;
    void writeDraftFiles(
      draftKey,
      drafts.map(({ name, mediaType, data, dataUrl }) => ({ name, mediaType, data, dataUrl })),
    );
  }, [drafts, draftKey]);

  const addFiles = useCallback(async (files: FileList | File[]) => {
    const accepted: AttachmentDraft[] = [];
    const rejected: string[] = [];
    const tooBig: string[] = [];
    for (const file of Array.from(files)) {
      const mediaType = file.type.toLowerCase() || "application/octet-stream";
      if (!isSupportedAttachment(mediaType, file.name)) {
        rejected.push(file.name);
        continue;
      }
      const big = tooBigWords(file, mediaType);
      if (big) {
        tooBig.push(big);
        continue;
      }
      try {
        const dataUrl = await readFile(file);
        accepted.push({
          key: `a${nextKey++}`,
          name: file.name,
          mediaType,
          data: base64Of(dataUrl),
          dataUrl: classifyAttachment(mediaType, file.name) === "image" ? dataUrl : null,
        });
      } catch {
        rejected.push(file.name);
      }
    }
    if (accepted.length > 0) {
      touched.current = dirty.current = true;
      setDrafts((d) => [...d, ...accepted]);
    }
    setError(turnedAwayWords(rejected, tooBig));
  }, []);

  const remove = useCallback((key: string) => {
    touched.current = dirty.current = true;
    setDrafts((d) => d.filter((a) => a.key !== key));
  }, []);

  const clear = useCallback(() => {
    setDrafts([]);
    setError(null);
  }, []);

  /** Paste of a file — the extension takes anything of `kind: "file"`. */
  const onPaste = useCallback(
    (e: React.ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      const files: File[] = [];
      for (const item of Array.from(items)) {
        if (item.kind !== "file") continue;
        const file = item.getAsFile();
        if (file) files.push(file);
      }
      if (files.length === 0) return; // a text paste is the textarea's own
      e.preventDefault();
      void addFiles(files);
    },
    [addFiles],
  );

  /** Drop anywhere on the panel, as the extension does. */
  const dropTargetProps = {
    onDragOver: (e: React.DragEvent) => {
      if (e.dataTransfer?.types?.includes("Files")) e.preventDefault();
    },
    onDrop: (e: React.DragEvent) => {
      const files = e.dataTransfer?.files;
      if (!files || files.length === 0) return;
      e.preventDefault();
      void addFiles(files);
    },
  };

  /** What `send` hands the wire: the drafts without their view-only fields. */
  const uploads = (): AttachmentUpload[] =>
    drafts.map(({ name, mediaType, data }) => ({ name, mediaType, data }));

  return {
    drafts,
    error,
    addFiles,
    remove,
    clear,
    onPaste,
    dropTargetProps,
    uploads,
  };
}

/* ---------- chips ---------- */

function DocumentIcon() {
  return (
    <svg
      className="size-3 shrink-0 text-muted-foreground"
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

function CloseIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      aria-hidden
    >
      <path d="M18 6 6 18M6 6l12 12" />
    </svg>
  );
}

/**
 * One attachment, as a pill. Images carry a thumbnail and their pixel
 * dimensions; everything else carries a document glyph. `onRemove` is what
 * makes it a draft rather than a sent one.
 */
export function AttachmentChip({
  name,
  mediaType,
  src,
  onRemove,
  onOpen,
}: {
  name: string;
  mediaType: string;
  /** image source — a `data:` URL while composing, the API route once sent */
  src: string | null;
  onRemove?: () => void;
  onOpen?: () => void;
}) {
  const isImage = classifyAttachment(mediaType, name) === "image";
  const [dimensions, setDimensions] = useState<string | null>(null);

  useEffect(() => {
    if (!isImage || !src) return;
    const img = new Image();
    img.onload = () => setDimensions(`${img.naturalWidth}×${img.naturalHeight}`);
    img.src = src;
  }, [isImage, src]);

  return (
    <div
      onClick={onOpen}
      role={onOpen ? "button" : undefined}
      tabIndex={onOpen ? 0 : undefined}
      onKeyDown={
        onOpen
          ? (e) => {
              if (e.target !== e.currentTarget) return;
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onOpen();
              }
            }
          : undefined
      }
      className={`group relative flex h-6 max-w-[180px] shrink-0 items-center gap-1 overflow-hidden rounded border border-border bg-card px-1.5 py-1 ${
        onOpen ? "cursor-pointer" : ""
      }`}
    >
      {isImage && src ? (
        <img src={src} alt="" className="size-3 shrink-0 rounded-[1px] object-cover" />
      ) : (
        <DocumentIcon />
      )}
      <span className="min-w-0 truncate text-2xs font-medium" title={name}>
        {name}
      </span>
      {dimensions && (
        <span className="shrink-0 text-2xs text-muted-foreground">{dimensions}</span>
      )}
      {onRemove && (
        <button
          type="button"
          title="Remove attachment"
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
          className="absolute inset-y-0 right-0 flex w-8 items-center justify-end bg-gradient-to-r from-transparent to-card pr-1.5 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
        >
          <CloseIcon className="size-3.5" />
        </button>
      )}
    </div>
  );
}

/** The extension's full-screen image preview: click the backdrop or Esc. */
export function ImagePreview({
  src,
  alt,
  onClose,
}: {
  src: string;
  alt: string;
  onClose: () => void;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    closeRef.current?.focus();
    // Capture, and stop it there: Escape closes the preview and must not also
    // reach the panel's interrupt handler underneath.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      // Immediate, and in the capture phase: the panel's own Escape handler
      // is a document listener too, and an Escape that closes a preview must
      // not also interrupt the turn underneath it.
      e.stopImmediatePropagation();
      onClose();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  if (typeof document === "undefined") return null;
  return createPortal(
    <div
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/85 p-6"
    >
      <div className="relative max-h-[90vh] max-w-[90vw]">
        <img
          src={src}
          alt={alt}
          className="max-h-[90vh] max-w-[90vw] rounded-lg object-contain shadow-2xl"
        />
        <button
          ref={closeRef}
          type="button"
          onClick={onClose}
          title="Close preview (Esc)"
          className="absolute -right-3 -top-3 flex size-7 items-center justify-center rounded-full border border-border bg-secondary text-foreground"
        >
          <CloseIcon className="size-3.5" />
        </button>
      </div>
    </div>,
    document.body,
  );
}

/** The row of chips above the composer input, while composing. */
export function AttachmentTray({
  drafts,
  onRemove,
}: {
  drafts: AttachmentDraft[];
  onRemove: (key: string) => void;
}) {
  const [preview, setPreview] = useState<AttachmentDraft | null>(null);
  if (drafts.length === 0) return null;
  return (
    <>
      <div className="flex gap-1 overflow-x-auto border-b border-border p-1.5">
        {drafts.map((a) => (
          <AttachmentChip
            key={a.key}
            name={a.name}
            mediaType={a.mediaType}
            src={a.dataUrl}
            onRemove={() => onRemove(a.key)}
            onOpen={a.dataUrl ? () => setPreview(a) : undefined}
          />
        ))}
      </div>
      {preview?.dataUrl && (
        <ImagePreview
          src={preview.dataUrl}
          alt={preview.name}
          onClose={() => setPreview(null)}
        />
      )}
    </>
  );
}

/**
 * The chips inside a sent user message. Bytes come from the attachments
 * route rather than the transcript, so a reload of a long session re-fetches
 * nothing the browser already holds.
 */
export function SentAttachments({
  sessionId,
  attachments,
}: {
  sessionId: string;
  attachments: AttachmentRef[];
}) {
  const [preview, setPreview] = useState<AttachmentRef | null>(null);
  const href = (a: AttachmentRef) => `/api/sessions/${sessionId}/attachments/${a.id}`;
  return (
    <>
      <div className="flex gap-1 overflow-x-auto pb-1.5">
        {attachments.map((a) => {
          const isImage = classifyAttachment(a.mediaType, a.name) === "image";
          return (
            <AttachmentChip
              key={a.id}
              name={a.name}
              mediaType={a.mediaType}
              src={isImage ? href(a) : null}
              onOpen={
                isImage
                  ? () => setPreview(a)
                  : // A document has nothing to preview, so the click is the
                    // extension's: hand the file over.
                    () => window.open(`${href(a)}?download`, "_blank")
              }
            />
          );
        })}
      </div>
      {preview && (
        <ImagePreview
          src={href(preview)}
          alt={preview.name}
          onClose={() => setPreview(null)}
        />
      )}
    </>
  );
}

/* ---------- the + menu ---------- */

function PlusIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden
    >
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

/**
 * The composer footer's `+`. The extension's menu has three rows — upload,
 * `@`-mentions, browser tabs — and afk has built the first; the other two
 * are still item 8 on the parity list, so this opens with one row and gains
 * the rest when they land.
 */
export function AttachMenu({
  disabled,
  onFiles,
}: {
  disabled?: boolean;
  onFiles: (files: FileList) => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="relative shrink-0" ref={rootRef}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        disabled={disabled}
        aria-label="Attach"
        title="Attach files"
        className="flex h-11 w-11 items-center justify-center rounded-[5px] text-muted-foreground hover:bg-card hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 lg:h-[26px] lg:w-[26px]"
      >
        <PlusIcon />
      </button>
      {open && (
        <div className="absolute bottom-full left-0 z-20 mb-2 min-w-[220px] rounded-lg border border-border bg-secondary p-1 shadow-lg">
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              inputRef.current?.click();
            }}
            className="min-h-11 w-full rounded px-2 py-1 text-left text-xs text-foreground hover:bg-card lg:min-h-0"
          >
            Upload from computer
          </button>
        </div>
      )}
      <input
        ref={inputRef}
        type="file"
        accept="*/*"
        multiple
        // The attribute, not a class: it is out of the accessibility tree
        // without a stylesheet too, where axe reads it at landing (AFK-2804).
        hidden
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) onFiles(e.target.files);
          e.target.value = "";
        }}
      />
    </div>
  );
}
