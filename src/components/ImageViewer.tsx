"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Maximize2, Minimize2, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { ScrollRegion } from "./ScrollRegion";
import { cn } from "@/lib/utils";

/* ---------------------------------------------------------------------------
 * The image viewer outside the transcript (AFK-4966): an Inbox still, an
 * `asset:` image in markdown and a sitting slide's still open here, full
 * screen. The transcript's attachments keep `ImagePreview`, which copies the
 * VS Code extension on purpose.
 *
 * - **Fit** draws the picture as wide as the screen allows and never larger
 *   than its real size, so a tall still scrolls down rather than shrinking to
 *   the screen's height.
 * - **Real size** draws it pixel for pixel, scrolling both ways. A click on
 *   the picture or the control in the bar switches between the two; the
 *   cursor shows which way a click goes, and only where the two differ.
 * - The picture sits in a `ScrollRegion`, so the box takes keyboard focus
 *   while it scrolls and the arrow keys move it.
 * - Esc, the close control or a click on the space round the picture closes
 *   it, and the dialog puts focus back where it was. Esc is caught in the
 *   capture phase and stopped there, as `ImagePreview` does, so a session
 *   panel's interrupt handler underneath never hears it.
 * ------------------------------------------------------------------------- */

/** The padding round the picture, in px: `p-3`. */
const PAD = 12;

export function ImageViewer({
  src,
  alt,
  open,
  onClose,
}: {
  src: string;
  /** The picture's description, which names the viewer too. */
  alt: string;
  open: boolean;
  onClose: () => void;
}) {
  const [real, setReal] = useState(false);
  // Whether the fitted picture is drawn smaller than it is, so real size differs.
  const [shrunk, setShrunk] = useState(false);
  const img = useRef<HTMLImageElement>(null);
  const region = useRef<HTMLElement | null>(null);

  // Against the box rather than the picture, so it reads the same at either size.
  // Until the person presses anything, focus goes to the box once the picture
  // is in and the box scrolls, so the arrow keys move it straight away: the
  // dialog picks its first stop before the picture has loaded.
  const untouched = useRef(true);
  const measure = useCallback(() => {
    const el = img.current;
    const box = region.current;
    if (!el?.naturalWidth || !box) return;
    setShrunk(el.naturalWidth > box.clientWidth - PAD * 2 + 1);
    requestAnimationFrame(() => {
      if (untouched.current && box.tabIndex === 0) box.focus();
    });
  }, []);

  useEffect(() => {
    if (!open) {
      setReal(false);
      return;
    }
    untouched.current = true;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      onClose();
    };
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", measure);
    // A picture already in the cache can load before its handler is there.
    const frame = requestAnimationFrame(measure);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", measure);
    };
  }, [open, onClose, measure]);

  const toggles = shrunk || real;
  const toggle = () => toggles && setReal((r) => !r);

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        showCloseButton={false}
        onKeyDownCapture={() => (untouched.current = false)}
        onPointerDownCapture={() => (untouched.current = false)}
        className="inset-0 top-0 bottom-0 h-dvh max-w-none gap-0 rounded-none border-0 bg-black p-0 pb-[env(safe-area-inset-bottom)] text-white sm:top-0 sm:bottom-0 sm:left-0 sm:max-w-none sm:translate-x-0 sm:translate-y-0 sm:rounded-none sm:pb-0"
      >
        <div className="flex shrink-0 items-center gap-2 px-3 py-2 pt-[max(0.5rem,env(safe-area-inset-top))]">
          <DialogTitle className="min-w-0 flex-1 truncate text-sm font-normal text-white/80">{alt}</DialogTitle>
          {toggles && (
            <Button variant="secondary" size="sm" onClick={() => setReal((r) => !r)}>
              {real ? <Minimize2 aria-hidden /> : <Maximize2 aria-hidden />}
              {real ? "Fit the screen" : "Real size"}
            </Button>
          )}
          <DialogClose render={<Button variant="secondary" size="icon-sm" title="Close (Esc)" />}>
            <XIcon aria-hidden />
            <span className="sr-only">Close</span>
          </DialogClose>
        </div>
        <ScrollRegion
          ref={region}
          label={alt}
          className="min-h-0 flex-1 overflow-auto overscroll-contain"
          onClick={(e) => {
            // The space round the picture closes it; the picture takes its own click.
            if (e.target === e.currentTarget || e.target === e.currentTarget.firstChild) onClose();
          }}
        >
          <div className={cn("flex min-h-full p-3", real ? "w-max" : "items-start justify-center")}>
            {/* eslint-disable-next-line @next/next/no-img-element -- a stored image, drawn as it was taken */}
            <img
              ref={img}
              src={src}
              alt={alt}
              onLoad={measure}
              onClick={toggle}
              className={cn(
                "h-auto rounded",
                real ? "max-w-none" : "max-w-full",
                toggles && (real ? "cursor-zoom-out" : "cursor-zoom-in"),
              )}
            />
          </div>
        </ScrollRegion>
      </DialogContent>
    </Dialog>
  );
}
