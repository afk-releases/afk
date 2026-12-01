"use client";

import { createContext, useContext } from "react";
import type { Scope } from "@/lib/scope";

/**
 * The scope a Settings page is at (AFK-980), so a card's link up a level —
 * "All clients › Model accounts" on a client's card — goes to that level's
 * tab under the same scope, and the switcher stays where it was.
 */
export const SettingsScope = createContext<Scope>({ kind: "all" });

export function useSettingsScope(): Scope {
  return useContext(SettingsScope);
}
