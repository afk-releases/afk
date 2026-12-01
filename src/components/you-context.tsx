"use client";

import { createContext, useContext, type ReactNode } from "react";
import { keepFor } from "@/lib/client-data";
import { draftsFor } from "@/lib/drafts";
import type { You } from "@/lib/you";

/**
 * Who you are on this page (AFK-978), read on the server once per page
 * (`whoYouAre`, `you.ts`) and handed down by the layout. A leaf below the
 * menu that shows you (`UserMenu.tsx`), so a component that only asks who
 * is reading loads no menu.
 */

const YouContext = createContext<You | null>(null);

export function YouProvider({ you, children }: { you: You; children: ReactNode }) {
  // A different person empties what the pages they left kept (AFK-3083).
  keepFor(you.id);
  // Drafts are theirs too (AFK-3092): nobody named keeps none.
  draftsFor(you.id);
  return <YouContext.Provider value={you}>{children}</YouContext.Provider>;
}

export function useYou(): You | null {
  return useContext(YouContext);
}
