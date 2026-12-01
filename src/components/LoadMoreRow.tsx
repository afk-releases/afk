"use client";

import { useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";

/**
 * The foot of a paged list (AFK-724): it loads the next page by itself once
 * it scrolls into view, which is what "loads as you scroll" is, and is a
 * button for whoever reaches it some other way. Says `Loading…` while a page
 * is on its way.
 */
export default function LoadMoreRow({
  onLoad,
  loading,
  label = "Load more",
}: {
  onLoad: () => void;
  loading: boolean;
  label?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const latest = useRef(onLoad);
  latest.current = onLoad;

  // Observed afresh after each page: a page too short to push the row out of
  // view loads the next one too, rather than waiting for a scroll that
  // cannot happen.
  useEffect(() => {
    const el = ref.current;
    if (loading || !el || typeof IntersectionObserver === "undefined") return;
    const seen = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) latest.current();
    });
    seen.observe(el);
    return () => seen.disconnect();
  }, [loading]);

  return (
    <div ref={ref} className="flex justify-center py-1">
      {loading ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : (
        <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={onLoad}>
          {label}
        </Button>
      )}
    </div>
  );
}
