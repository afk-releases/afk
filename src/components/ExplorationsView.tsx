"use client";

import { useEffect, useState } from "react";
import { type ExplorationsPayload } from "@/lib/domain/activity";
import { explorationNeedsYou, type Exploration, type ExplorationPlace } from "@/lib/domain/sessions";
import { useDetail, useDoc, useUrlState } from "@/lib/client-data";
import { searchWords } from "@/lib/search-words";
import { SEARCH_SETTLE_MS, useSettled } from "@/hooks/use-settled";
import { matchesPlace, scopePlaces } from "@/lib/exploration-places";
import type { PageScope } from "@/lib/scope";
import { useOlderSessions } from "@/lib/session-pages-client";
import PageHeader from "./PageHeader";
import { useYou } from "./you-context";
import { waitingOnWords, waitsOn } from "@/lib/waiting-on";
import Explorations from "./Explorations";
import { useSessionUrlState } from "./SessionPane";
import TabTitle, { TAB_RANK } from "./TabTitle";
import { refTitle } from "@/lib/tab-title";

/**
 * Explorations: every conversation started from a prompt, wherever it belongs
 * (AFK-323).
 *
 * The column below is the one a product's Explorations tab used to be —
 * composer, Open / Delivering / Done (AFK-1591), rows, the selected transcript beside, the details
 * pane behind its toggle. What changed is what feeds it: every active product
 * and every client at once, in **one flat list, newest first by birth**
 * (AFK-301), with each row's band saying where it belongs. Not grouped by
 * product: grouping would rebuild the tab we just took away, and the question
 * this screen answers is "what have I got going", which is one list.
 *
 * Reaching one product's explorations is now filtering this list to that
 * product. That is the whole of what the product page's tab did, and it costs
 * a click there and saves a navigation from anywhere else.
 *
 * The page keeps only what is the page: the header, the poll, and `?doc=`,
 * which is read here rather than in the column for the reason ProductView
 * reads it — a document an exploration keeps opens in the transcript's place
 * (AFK-156), and the host is what a `doc:` link resolves onto.
 */
export default function ExplorationsView({ scope }: { scope: PageScope }) {
  const [sessionParam] = useSessionUrlState();
  // The one session the list does not hold — a link to an archived product's
  // exploration, or one started a poll ago. The server is asked for it by
  // name rather than for everything: see the route. Held in state so the
  // endpoint is stable while you click about among rows that *are* listed.
  const [chase, setChase] = useState<string | null>(null);
  // The scope's places narrow the ended pages on the server (AFK-724,
  // AFK-829), so a page of them is a page and the counts are the scope's.
  const places = scopePlaces(scope);
  // The search under the chips (AFK-1594), kept in `?q=` and answered by the
  // server over the whole scope, since Delivering and Done page. The box
  // writes `?q=` at every key; the reads follow once typing pauses (AFK-1727).
  const [searchParam, setSearchParam] = useUrlState("q", null);
  const words = searchWords(useSettled((searchParam ?? "").trim(), SEARCH_SETTLE_MS));
  const query = new URLSearchParams();
  if (places.products.length > 0) query.set("product", places.products.join(","));
  if (places.clients.length > 0) query.set("client", places.clients.join(","));
  if (words.length > 0) query.set("q", words.join(" "));
  const endpoint = query.size > 0 ? `/api/explorations?${query}` : "/api/explorations";
  const { data, failure, refresh } = useDetail<ExplorationsPayload>(
    chase ? `${endpoint}${query.size > 0 ? "&" : "?"}session=${encodeURIComponent(chase)}` : endpoint,
  );
  const { doc, selectedDocId, setSelectedDocId } = useDoc();
  // Older pages of Delivering and of Done, each as its list scrolls (AFK-724,
  // AFK-1591); newest first.
  const join = query.size > 0 ? "&" : "?";
  const olderDelivering = useOlderSessions<Exploration>(`${endpoint}${join}place=delivering`, data?.more?.delivering ?? null);
  const olderDone = useOlderSessions<Exploration>(`${endpoint}${join}place=done`, data?.more?.done ?? null);
  const sessions = olderDone.merge(olderDelivering.merge(data?.sessions ?? [])).reverse();
  const you = useYou();

  useEffect(() => {
    if (!sessionParam || !data) return;
    if (data.sessions.some((s) => s.id === sessionParam)) return;
    // Asked already and it is still not here: the id names nothing. Asking
    // again on every poll would be a loop.
    if (chase === sessionParam) return;
    setChase(sessionParam);
  }, [sessionParam, data, chase]);

  // Every exploration in the scope, not only the pages loaded (AFK-1591);
  // under a search, the chips count its matches and the header still the lot.
  const sum = (keyed: ExplorationsPayload["counts"]) => {
    const out: Record<ExplorationPlace, number> = { open: 0, delivering: 0, done: 0 };
    for (const [key, n] of Object.entries(keyed)) {
      const [altitude, id] = key.split(":");
      if (!matchesPlace({ id, altitude: altitude === "client" ? "client" : "product" }, places)) continue;
      for (const place of ["open", "delivering", "done"] as const) out[place] += n[place] ?? 0;
    }
    return out;
  };
  const counts = sum(data?.counts ?? {});
  const found = data?.found ? sum(data.found) : null;
  const unmatched = new Set(data?.unmatched ?? []);
  // Open is sent whole, so its rows say how many there wait on the reader
  // (AFK-1040), ended ones still in Open included.
  const blocked = sessions.filter(
    (s) => s.place === "open" && explorationNeedsYou(s) && waitingOnWords(waitsOn(s), you) === "Needs you",
  ).length;
  const shown = sessionParam ? sessions.find((s) => s.id === sessionParam) : undefined;

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* The open session leads the tab as its own page reads, and a doc over it (AFK-867). */}
      {shown && <TabTitle selected={refTitle(shown.ref, shown.title)} />}
      {doc && doc.id === selectedDocId && <TabTitle selected={doc.title} rank={TAB_RANK.doc} />}
      <PageHeader
        // No crumb: Explorations is under nothing, as Backlog and Activity
        // are. The filter is not here but in the column's chip row, beside
        // Open / Delivering / Done — it narrows the list, and the list is down there.
        title="Explorations"
        meta={
          data && counts.open + counts.delivering + counts.done > 0 ? (
            <span className="text-xs text-muted-foreground">
              {counts.open} open
              {blocked > 0 && <span className="text-warning"> · {blocked} needs you</span>}
              <span className="max-lg:hidden">
                {" "}· {counts.delivering} delivering · {counts.done} done
              </span>
            </span>
          ) : undefined
        }
      />
      <Explorations
        scope={scope}
        sessions={sessions}
        places={data?.places ?? []}
        counts={found ?? counts}
        search={{
          value: searchParam ?? "",
          onChange: (q) => setSearchParam(q.trim() ? q : null),
          // A search the server has not answered yet narrows nothing.
          active: words.length > 0 && found !== null,
          unmatched,
        }}
        more={{ delivering: olderDelivering.more, done: olderDone.more }}
        loaded={data !== null}
        failure={failure}
        refresh={refresh}
        doc={selectedDocId ? doc : null}
        onSelectDoc={setSelectedDocId}
      />
    </div>
  );
}
