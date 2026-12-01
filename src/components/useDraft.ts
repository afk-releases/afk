"use client";

import { useCallback, useEffect, useRef } from "react";
import { readDraft, writeDraft, type Draft } from "@/lib/drafts";

/**
 * A box's kept draft (AFK-3092): `restore` is handed what was kept under
 * `key` once the box has mounted, and `save` keeps what the person types.
 *
 * Read after mount, never during render, so the server's page and the
 * browser's first frame agree (as `useWhereMemory` reads). A restore never
 * overwrites typing: it is skipped where `save` has run since the key was
 * last taken up. Only `save` writes, so a box emptied by a send in flight
 * keeps its draft until the caller clears it on the send being accepted
 * (`clearDraft`), and a failed send leaves it there for a return.
 */
export function useDraft(key: string | null, restore: (draft: Draft) => void) {
  const typed = useRef(false);
  const restoreRef = useRef(restore);
  restoreRef.current = restore;

  useEffect(() => {
    typed.current = false;
    if (!key) return;
    const draft = readDraft(key);
    if (draft && !typed.current) restoreRef.current(draft);
  }, [key]);

  const save = useCallback(
    (text: string, extra?: Record<string, unknown>) => {
      typed.current = true;
      if (key) writeDraft(key, text, extra);
    },
    [key],
  );

  return { save };
}
