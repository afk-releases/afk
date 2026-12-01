"use client";

import { useDetail } from "@/lib/client-data";
import { PLACE_DOWN_RUN, probeName, sourceName, type ProbedUrl, type WatchedPlaces, type WatchingSource } from "@/lib/watched-places";
import { sinceCompact } from "./ActivityCard";
import Loading from "./Loading";
import { Card } from "./OverviewCard";

/**
 * A reading older than three turns of its clock never shows as now: the
 * probe reads each minute, the alert poll every 5 (the UX standard's *What
 * watches a place is named one way, beside its last reading*).
 */
const PROBE_STALE_MS = 3 * 60_000;
const POLL_STALE_MS = 15 * 60_000;

type Reading = { text: React.ReactNode; warn: boolean };

const stale = (at: string, ms: number, now: number) => now - Date.parse(at) > ms;

function probeReading(u: ProbedUrl, now: number): Reading {
  if (!u.at) return { text: "Not read yet", warn: false };
  if (stale(u.at, PROBE_STALE_MS, now)) return { text: `Not read for ${sinceCompact(u.at)}`, warn: false };
  if (u.failures >= PLACE_DOWN_RUN) return { text: `Down for ${sinceCompact(u.failingSince ?? u.at)}`, warn: true };
  return { text: "Up", warn: false };
}

function sourceReading(s: WatchingSource, now: number): Reading {
  if (!s.enabled) return { text: "Off", warn: false };
  if (s.needs.length > 0) {
    return {
      text: (
        <>
          Needs{" "}
          {s.needs.map((v, i) => (
            <span key={v}>
              {i > 0 && " and "}
              <code className="font-mono">{v}</code>
            </span>
          ))}
        </>
      ),
      warn: true,
    };
  }
  if (!s.readAt) return { text: "Not read yet", warn: false };
  if (stale(s.readAt, POLL_STALE_MS, now)) return { text: `Not read for ${sinceCompact(s.readAt)}`, warn: false };
  if (s.reachable === false) return { text: "Can't read it", warn: true };
  if (s.failing > 0) return { text: `${s.failing} failing`, warn: true };
  if (s.returned === 0) return { text: "Watches nothing", warn: false };
  return { text: "OK", warn: false };
}

function Line({ what, reading }: { what: string; reading: Reading }) {
  return (
    <li className="flex flex-wrap items-center gap-x-2 gap-y-0.5 py-1 text-sm">
      <span className="min-w-0 flex-1 break-words">{what}</span>
      <span className={`text-xs ${reading.warn ? "text-warning" : "text-muted-foreground"}`}>{reading.text}</span>
    </li>
  );
}

function SourceLines({ sources, now }: { sources: WatchingSource[]; now: number }) {
  return (
    <>
      {sources.map((s) => (
        <Line key={`${s.kind} ${s.label}`} what={sourceName(s)} reading={sourceReading(s, now)} />
      ))}
    </>
  );
}

/**
 * What watches each place the product serves people from, on the ops
 * manager's page (AFK-2877): a line for each URL afk's probe reads at the
 * place and for each alert source tied to it, each beside its last reading,
 * then every other source. Not drawn, on Laurence's call (AFK-2852's
 * Decided 11); its words are the UX manager's (AFK-4620).
 */
export default function WatchedPlacesCard({ productId, productName }: { productId: string; productName: string }) {
  const { data, failure } = useDetail<WatchedPlaces>(`/api/products/${encodeURIComponent(productId)}/watched`);
  if (!data) {
    return (
      <Card label="What watches each place">
        <Loading failure={failure} />
      </Card>
    );
  }
  const now = Date.now();
  return (
    <Card label="What watches each place">
      <p className="text-xs text-muted-foreground">
        {data.policy === "unaccepted"
          ? "Places show here once you accept the Ops policy."
          : data.policy === "serves_none"
            ? `Under the Ops policy, ${productName} serves nobody. Places show here once the policy names one.`
            : data.policy === "none_named"
              ? `Places show here once the Ops policy names one ${productName} serves people from.`
              : `The places ${productName} serves people from, as the Ops policy names them, and what wakes the ops manager when one is down or failing.`}
      </p>
      {data.places.map((p) => (
        <section key={p.place} aria-label={p.label} className="border-t border-border pt-1.5">
          <h3 className="text-sm font-medium">{p.label}</h3>
          {!p.probe && p.sources.length === 0 ? (
            <p className="py-1 text-sm text-muted-foreground">Nothing watches this place.</p>
          ) : (
            <ul className="flex flex-col">
              {(p.probe ?? []).map((u) => (
                <Line key={u.url} what={probeName(u.url)} reading={probeReading(u, now)} />
              ))}
              <SourceLines sources={p.sources} now={now} />
            </ul>
          )}
        </section>
      ))}
      {data.unplaced.length > 0 && (
        <section aria-label="Not tied to a place" className="border-t border-border pt-1.5">
          <h3 className="text-sm font-medium">Not tied to a place</h3>
          <ul className="flex flex-col">
            <SourceLines sources={data.unplaced} now={now} />
          </ul>
        </section>
      )}
    </Card>
  );
}
