"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { REF_KINDS_MAX, type RefKind } from "@/lib/domain/journeys";
import { POLL_MS } from "@/lib/client-data";
import { behindBuild } from "@/lib/build-client";
import { useLive } from "@/lib/live-client";
import { normalizeRef } from "@/lib/refs";

/**
 * What each ref on the page names, for the icon on it (AFK-1835): one cache
 * at the root, beside `RefPrefixProvider`, so a page full of refs costs one
 * request however many refs it shows and however many components draw them.
 *
 * - Each ref a component draws (`useRefKind`) is gathered, and every ref
 *   gathered in one tick goes in one request, split at `REF_KINDS_MAX`.
 * - An answer is kept until the live channel's next nudge (ADR 0032). Then
 *   the refs still on screen are asked again, in the requests they were last
 *   asked in, and the rest are dropped, as every other read on the board refetches on a nudge, so a
 *   re-pinned kind or an epic's new colour shows without a reload. With the
 *   channel down it asks again at the board's poll cadence instead.
 *
 * `undefined` is not known yet, for which a host keeps the icon's slot
 * empty; `null` names nothing the reader can see, which drops the slot.
 */
type Known = RefKind | null;
type Listener = () => void;

export interface RefKindCache {
  /** Hear a ref's answer, until the returned function is called; drawing it is what asks for it. */
  watch(ref: string, listener: Listener): () => void;
  get(ref: string): Known | undefined;
  /** Ask again for every ref still drawn, and forget the rest. */
  refresh(): void;
  /** Hear whether anything is drawn at all, which is when the cache listens to the live channel. */
  watchUse(listener: (used: boolean) => void): () => void;
}

/** The cache's logic, apart from React so it can be driven in a test with a stubbed fetch. */
export function refKindCache(
  load: (refs: string[]) => Promise<Record<string, RefKind>> = fetchRefKinds,
): RefKindCache {
  const known = new Map<string, Known>();
  const watchers = new Map<string, Set<Listener>>();
  const uses = new Set<(used: boolean) => void>();
  let pending = new Set<string>();
  /** Asked and not yet answered, so a second host drawing the same ref asks nothing more. */
  const asking = new Set<string>();
  let flushing: ReturnType<typeof setTimeout> | null = null;
  /**
   * The request each ref was last asked in. Asked again, the refs still drawn
   * go in the same requests, so a page polls the URLs it has already read
   * rather than new ones, which would keep it from settling (AFK-9229).
   */
  const batchOf = new Map<string, string[]>();

  const tell = (ref: string) => watchers.get(ref)?.forEach((l) => l());

  function ask(refs: Iterable<string>) {
    for (const ref of refs) if (!asking.has(ref)) pending.add(ref);
    if (flushing || pending.size === 0) return;
    flushing = setTimeout(flush, 0);
  }

  async function flush() {
    flushing = null;
    const refs = [...pending].sort();
    pending = new Set();
    for (const ref of refs) asking.add(ref);
    for (let i = 0; i < refs.length; i += REF_KINDS_MAX) void answer(refs.slice(i, i + REF_KINDS_MAX));
  }

  async function answer(refs: string[]) {
    for (const ref of refs) batchOf.set(ref, refs);
    let got: Record<string, RefKind>;
    try {
      got = await load(refs);
    } catch {
      // Unanswered, a ref keeps whatever it showed: an outage is not "names nothing".
      return;
    } finally {
      for (const ref of refs) asking.delete(ref);
    }
    for (const ref of refs) {
      if (!watchers.has(ref)) continue;
      const next = got[ref] ?? null;
      if (same(known.get(ref), next)) continue;
      known.set(ref, next);
      tell(ref);
    }
  }

  return {
    watch(ref, listener) {
      let set = watchers.get(ref);
      const first = watchers.size === 0;
      if (!set) {
        set = new Set();
        watchers.set(ref, set);
      }
      set.add(listener);
      if (first) uses.forEach((u) => u(true));
      if (!known.has(ref)) ask([ref]);
      return () => {
        set.delete(listener);
        if (set.size > 0) return;
        watchers.delete(ref);
        if (watchers.size === 0) uses.forEach((u) => u(false));
      };
    },
    get: (ref) => known.get(ref),
    refresh() {
      // A page behind the server's build reads nothing more (AFK-2875).
      if (behindBuild()) return;
      for (const ref of known.keys()) if (!watchers.has(ref)) known.delete(ref);
      for (const ref of batchOf.keys()) if (!watchers.has(ref)) batchOf.delete(ref);
      const again = new Set<string[]>();
      const loose: string[] = [];
      for (const ref of watchers.keys()) {
        const batch = batchOf.get(ref);
        if (batch) again.add(batch);
        else loose.push(ref);
      }
      for (const batch of again) {
        const still = batch.filter((ref) => watchers.has(ref) && !asking.has(ref));
        if (still.length === 0) continue;
        for (const ref of still) asking.add(ref);
        void answer(still);
      }
      ask(loose);
    },
    watchUse(listener) {
      uses.add(listener);
      listener(watchers.size > 0);
      return () => {
        uses.delete(listener);
      };
    },
  };
}

function same(a: Known | undefined, b: Known): boolean {
  return a === b || (a !== undefined && JSON.stringify(a) === JSON.stringify(b));
}

async function fetchRefKinds(refs: string[]): Promise<Record<string, RefKind>> {
  const res = await fetch(`/api/refs?refs=${refs.map(encodeURIComponent).join(",")}`);
  if (!res.ok) throw new Error(`refs: ${res.status}`);
  return ((await res.json()) as { refs: Record<string, RefKind> }).refs;
}

const RefKindContext = createContext<RefKindCache | null>(null);

export function RefKindsProvider({ children }: { children: ReactNode }) {
  const [cache] = useState(() => refKindCache());
  const [used, setUsed] = useState(false);
  useEffect(() => cache.watchUse(setUsed), [cache]);
  const refresh = useCallback(() => cache.refresh(), [cache]);
  // Only while a ref is drawn, so a page with none opens no channel for it.
  const connected = useLive(used ? refresh : null);
  useEffect(() => {
    if (!used || connected) return;
    const timer = setInterval(refresh, POLL_MS);
    return () => clearInterval(timer);
  }, [used, connected, refresh]);
  return <RefKindContext.Provider value={cache}>{children}</RefKindContext.Provider>;
}

/**
 * What a ref names, for its icon: `undefined` while it is being asked,
 * `null` where it names nothing the reader can see. Outside the provider (a
 * test, a portal rendered apart) every ref reads as not known yet.
 */
export function useRefKind(raw: string): Known | undefined {
  const cache = useContext(RefKindContext);
  const ref = normalizeRef(raw);
  const subscribe = useCallback(
    (listener: Listener) => (cache ? cache.watch(ref, listener) : () => {}),
    [cache, ref],
  );
  return useSyncExternalStore(
    subscribe,
    () => cache?.get(ref),
    () => undefined,
  );
}
