"use client";

import { useEffect, useState } from "react";

/** How long typing pauses before a search reads the server (Todos, Explorations). */
export const SEARCH_SETTLE_MS = 250;

/** A value once it has held still for `ms`; an empty one at once, so clearing is instant. */
export function useSettled(value: string, ms: number): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    if (value === "") {
      setSettled("");
      return;
    }
    const t = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return settled;
}
