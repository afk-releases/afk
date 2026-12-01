"use client";

import { createContext, useContext, useMemo, type ReactNode } from "react";
import { useAppStatus } from "./StatusProvider";

/**
 * Which prefixes refs are minted under, for the two things that run in the
 * browser and have to recognise one: the prose auto-linker and the link
 * renderer it feeds. Since TODO-121 that set is data — a client chooses its
 * todos' prefix and a product may override it — so neither can go on
 * matching a constant.
 *
 * Two sources, deliberately. The root layout reads the set on the server and
 * passes it as `seed`, so prose auto-links on first paint with no flash and no
 * fetch. The status poll carries it too, so a tab left open across a rotation
 * picks the new prefix up within a tick rather than needing a refresh — which
 * is the only window in which a ref could render as plain text.
 *
 * The list is small (one entry per prefix ever used) and changes about once a
 * year, which is why it rides a payload that already ships the whole nav tree
 * rather than earning a poll of its own.
 */
const RefPrefixContext = createContext<string[]>([]);

export function RefPrefixProvider({
  seed,
  children,
}: {
  seed: string[];
  children: ReactNode;
}) {
  const live = useAppStatus()?.refPrefixes;
  // Keyed on content, not identity: the poll hands back a fresh array every
  // tick, and passing that straight through would re-render every Markdown
  // block in the app five seconds apart forever.
  const key = (live ?? seed).join(",");
  return (
    <RefPrefixContext.Provider value={useMemo(() => key.split(",").filter(Boolean), [key])}>
      {children}
    </RefPrefixContext.Provider>
  );
}

export function useRefPrefixes(): string[] {
  return useContext(RefPrefixContext);
}
