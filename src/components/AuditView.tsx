"use client";

import { format } from "date-fns/format";
import { isToday } from "date-fns/isToday";
import { isYesterday } from "date-fns/isYesterday";
import { Download, LoaderCircle } from "lucide-react";
import { useEffect, useState } from "react";
import type { AuditKind } from "@/lib/domain/delivery-chains";
import { AUDIT_KIND_LABEL, AUDIT_KINDS, monthLabel, type AuditRow } from "@/lib/audit";
import { wallClock } from "@/lib/board-calendar";
import { useDetail, useUrlState } from "@/lib/client-data";
import type { RecordBuild } from "@/lib/change-record-builds";
import { scopeParams, type PageScope } from "@/lib/scope";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import Loading, { ReadFailed } from "./Loading";
import PageHeader from "./PageHeader";
import { useWrite } from "./useWrite";
import { PersonAvatar } from "./PersonAvatar";
import RefChip from "./RefChip";

/**
 * Audit (AFK-1041, ADR 0079), as *Audit: every decision a person made, and
 * on what authority* drew it: a page at every scope, beside Spend and
 * Metrics. Each row is one decision: when, who, as what (the role or
 * approver group they held then, and where it came from), what, and on
 * what. A delivery needing two approvals shows both. Cut by person, kind and
 * month, the newest `AUDIT_SHOWN` shown with how many the cut holds; Export
 * gives every one as CSV or JSON (AFK-8984). At a product's
 * scope, its Admin's Export also gives the record of changes (AFK-3776):
 * every change landed or delivered in the month, joined to its todo,
 * decisions, checks, Verify and deliveries, as JSON or as a page. A month
 * of a product's changes takes longer to build than the door holds a
 * request (AFK-5444), so asking for it starts a build: the page names its
 * step under the header as afk reads it, then offers the download, or says
 * why it failed with Try again.
 */

interface AuditPayload {
  scope: string;
  month: string;
  /** Every decision at this scope in the month. */
  total: number;
  /** Those the person and kind cut hold, of which `rows` are the newest (AFK-8984). */
  matching: number;
  /** Whether you may export the record of changes here: at a product's scope, as its Admin. */
  changes: boolean;
  rows: AuditRow[];
  people: { id: string; name: string }[];
}

const EVERYONE = "everyone";
const EVERY_KIND = "every";

function when(iso: string): string {
  const d = new Date(iso);
  if (isToday(d)) return `Today ${format(d, "HH:mm")}`;
  if (isYesterday(d)) return `Yesterday ${format(d, "HH:mm")}`;
  return format(d, "d MMM HH:mm");
}

/** The board's month and the eleven before it, newest first, as `YYYY-MM`: the months the server cuts (AFK-10044). */
function recentMonths(now = new Date()): string[] {
  const { y, m } = wallClock(now);
  return Array.from({ length: 12 }, (_, i) => {
    const at = new Date(Date.UTC(y, m - 1 - i, 1));
    return `${at.getUTCFullYear()}-${String(at.getUTCMonth() + 1).padStart(2, "0")}`;
  });
}

export default function AuditView({ scope }: { scope: PageScope }) {
  const [person, setPerson] = useUrlState("person", null);
  const [kind, setKind] = useUrlState("kind", null);
  const [month, setMonth] = useUrlState("month", null);
  const query = scopeParams(scope.scope);
  if (person) query.set("person", person);
  if (kind) query.set("kind", kind);
  if (month) query.set("month", month);
  const { data, missing, failure } = useDetail<AuditPayload>(`/api/audit?${query}`);
  const exportHref = (fmt: "csv" | "json") => {
    const q = new URLSearchParams(query);
    if (data) q.set("month", data.month);
    q.set("format", fmt);
    return `/api/audit?${q}`;
  };
  const builds = `/api/audit/changes?${scopeParams(scope.scope)}`;
  const product = scope.scope.kind === "product" ? scope.scope.id : "";

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <PageHeader
        title="Audit"
        meta={
          data && (
            <span className="text-xs text-muted-foreground max-lg:hidden">
              {data.scope} · {data.total.toLocaleString("en-GB")} {data.total === 1 ? "decision" : "decisions"} in {monthLabel(data.month)}
            </span>
          )
        }
        controls={
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button variant="outline" size="sm" data-usage="Export audit" />}>
              <Download />
              Export…
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuGroup>
                <DropdownMenuLabel>These decisions</DropdownMenuLabel>
                <DropdownMenuItem render={<a href={exportHref("csv")} download />}>As CSV</DropdownMenuItem>
                <DropdownMenuItem render={<a href={exportHref("json")} download />}>As JSON</DropdownMenuItem>
              </DropdownMenuGroup>
              {data?.changes && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuGroup>
                    <DropdownMenuLabel>Record of changes in {monthLabel(data.month)}</DropdownMenuLabel>
                    <RecordAsk builds={builds} product={product} month={data.month} format="html" />
                    <RecordAsk builds={builds} product={product} month={data.month} format="json" />
                  </DropdownMenuGroup>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        }
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-6xl flex-col gap-3 p-4 lg:p-6">
          {data?.changes && <RecordBuildLine builds={builds} product={product} />}
          <div className="flex flex-wrap gap-2">
            <Select
              items={{ [EVERYONE]: "Everyone", ...Object.fromEntries((data?.people ?? []).map((p) => [p.id, p.name])) }}
              value={person ?? EVERYONE}
              onValueChange={(v) => setPerson(v === EVERYONE ? null : (v as string))}
            >
              <SelectTrigger size="sm" aria-label="Who">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={EVERYONE}>Everyone</SelectItem>
                {data?.people.map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {p.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select
              items={{ [EVERY_KIND]: "Every kind of decision", ...AUDIT_KIND_LABEL }}
              value={kind ?? EVERY_KIND}
              onValueChange={(v) => setKind(v === EVERY_KIND ? null : (v as string))}
            >
              <SelectTrigger size="sm" aria-label="Kind of decision">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={EVERY_KIND}>Every kind of decision</SelectItem>
                {AUDIT_KINDS.map((k: AuditKind) => (
                  <SelectItem key={k} value={k}>
                    {AUDIT_KIND_LABEL[k]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select
              items={Object.fromEntries(recentMonths().map((m) => [m, monthLabel(m)]))}
              value={month ?? data?.month ?? recentMonths()[0]}
              onValueChange={(v) => setMonth(v === recentMonths()[0] ? null : (v as string))}
            >
              <SelectTrigger size="sm" aria-label="Month">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {recentMonths().map((m) => (
                  <SelectItem key={m} value={m}>
                    {monthLabel(m)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {missing ? (
            <p className="text-sm text-muted-foreground">Audit could not be read.</p>
          ) : !data ? (
            <Loading failure={failure} name="Audit" />
          ) : data.rows.length === 0 ? (
            <p className="text-sm text-muted-foreground">No decision by a person is recorded here for {monthLabel(data.month)}.</p>
          ) : (
            <>
              {data.rows.length < data.matching && (
                <p className="text-sm text-muted-foreground">
                  {`The newest ${data.rows.length.toLocaleString("en-GB")} of ${data.matching.toLocaleString("en-GB")} decisions are shown here. Export holds every one.`}
                </p>
              )}
              {/* Desk: a table that never scrolls sideways (AFK-1999). What and
                  the source wrap anywhere, so no long token widens it, and On
                  never wraps, since a cut ref names another todo. */}
              <div className="overflow-hidden rounded-lg border border-border max-lg:hidden">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-border text-left text-2xs uppercase tracking-wide text-muted-foreground">
                      <th className="px-3 py-2 font-medium">When</th>
                      <th className="px-3 py-2 font-medium">Who</th>
                      <th className="px-3 py-2 font-medium">As</th>
                      <th className="px-3 py-2 font-medium">What</th>
                      <th className="px-3 py-2 font-medium">On</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {data.rows.map((r, i) => (
                      <tr key={`${r.at}-${i}`} className="align-top">
                        <td className="px-3 py-2.5 text-xs whitespace-nowrap text-muted-foreground">{when(r.at)}</td>
                        <td className="px-3 py-2.5">
                          <span className="flex items-center gap-2">
                            <PersonAvatar name={r.who} id={r.personId} size="sm" />
                            <span className="whitespace-nowrap">{r.who}</span>
                          </span>
                        </td>
                        <td className="px-3 py-2.5">
                          <span className="flex flex-col">
                            <span className="text-xs">{r.as}</span>
                            <span className="text-2xs text-muted-foreground [overflow-wrap:anywhere]">{r.source}</span>
                          </span>
                        </td>
                        <td className="px-3 py-2.5 [overflow-wrap:anywhere]">{r.what}</td>
                        <td className="px-3 py-2.5 whitespace-nowrap">{r.on && <RefChip refId={r.on} />}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {/* Phone: each decision stacked, as an Inbox phone row is: Who and
                  When, then What, then As with its source and On. Nothing is
                  cut, so a 320pt phone still reads every column whole. */}
              <ul className="divide-y divide-border rounded-lg border border-border text-sm lg:hidden">
                {data.rows.map((r, i) => (
                  <li key={`${r.at}-${i}`} className="flex flex-col gap-1.5 px-3 py-2.5">
                    <span className="flex min-w-0 items-start gap-2">
                      <PersonAvatar name={r.who} id={r.personId} size="sm" />
                      <span className="min-w-0 [overflow-wrap:anywhere]">{r.who}</span>
                      <span className="ml-auto shrink-0 pl-2 text-xs whitespace-nowrap text-muted-foreground">{when(r.at)}</span>
                    </span>
                    <span className="[overflow-wrap:anywhere]">{r.what}</span>
                    <span className="flex min-w-0 items-start gap-2">
                      <span className="min-w-0 flex-1">
                        <span className="text-xs">As {r.as}</span>
                        <span className="text-2xs text-muted-foreground [overflow-wrap:anywhere]"> · {r.source}</span>
                      </span>
                      {r.on && (
                        <span className="shrink-0">
                          <RefChip refId={r.on} />
                        </span>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
          {data && (
            <p className="text-xs text-muted-foreground">
              Every approval, answer, role and setting changed by a person at {data.scope}, with the role they held at the time and where it came from.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

const FORMAT_WORDS: Record<RecordBuild["format"], string> = { html: "as a page", json: "as JSON" };

/** A record's size as a person reads it: "3.4 MB". */
function size(bytes: number): string {
  return bytes < 1_000_000 ? `${Math.max(1, Math.round(bytes / 1000))} kB` : `${(bytes / 1_000_000).toFixed(1)} MB`;
}

type BuildsPayload = { builds: RecordBuild[]; refused?: string; asking?: boolean };

/**
 * Ask for a build of the record of changes (AFK-5444), drawn through
 * useWrite so only an Admin of the product is offered it. The ask is
 * answered at once; while it is out the line under the header says so, and
 * a refusal reads there in afk's words.
 */
function useRecordAsk(builds: string, product: string) {
  const { setData, refresh } = useDetail<BuildsPayload>(builds);
  const send = useWrite("POST", `/api/audit/changes?product=${product}`, product);
  if (!send) return null;
  return async (month: string, format: RecordBuild["format"]) => {
    const q = new URLSearchParams(builds.split("?")[1]);
    q.set("month", month);
    q.set("format", format);
    setData((prev) => ({ builds: prev?.builds ?? [], asking: true }));
    const sent = await send<{ error?: string }>({ url: `/api/audit/changes?${q}` });
    const refused = sent.ok ? null : sent.line;
    if (refused) setData((prev) => ({ builds: prev?.builds ?? [], refused: refused ?? undefined }));
    else await refresh();
  };
}

function RecordAsk({ builds, product, month, format }: { builds: string; product: string; month: string; format: RecordBuild["format"] }) {
  const ask = useRecordAsk(builds, product);
  if (!ask) return null;
  return (
    <DropdownMenuItem data-usage="Export record of changes" onClick={() => void ask(month, format)}>
      {format === "html" ? "As a page" : "As JSON"}
    </DropdownMenuItem>
  );
}

/**
 * The person's build of the record of changes, under Audit's header: its
 * step while it runs, read again each second, then the download, or why it
 * failed with Try again.
 */
function RecordBuildLine({ builds, product }: { builds: string; product: string }) {
  // Read each second only while a build runs; a nudge brings its start and end.
  const [running, setRunning] = useState(false);
  const { data, failure } = useDetail<BuildsPayload>(builds, running ? { pollMs: 1000 } : {});
  const ask = useRecordAsk(builds, product);
  const build = data?.builds?.[0];
  const runs = !!build && !build.readyAt && !build.failed;
  useEffect(() => setRunning(runs), [runs]);
  // Drawn only while a build stands; a first read that failed says so in its place (AFK-9161).
  if (failure !== null) return <ReadFailed failure={failure} name="Your build of the record of changes" />;
  if (data?.asking)
    return (
      <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
        <LoaderCircle className="size-4 animate-spin" aria-hidden />
        Asking afk to build the record of changes…
      </p>
    );
  if (data?.refused)
    return (
      <p role="status" className="text-sm text-destructive">
        The record of changes wasn&apos;t asked for: {data.refused}
      </p>
    );
  if (!build) return null;
  const what = `The record of changes for ${monthLabel(build.month)}, ${FORMAT_WORDS[build.format]},`;
  if (build.failed)
    return (
      <div role="status" className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-destructive">{build.failed}</span>
        {ask && (
          <Button variant="outline" size="sm" onClick={() => void ask(build.month, build.format)} data-usage="Try record of changes again">
            Try again
          </Button>
        )}
      </div>
    );
  if (build.readyAt)
    return (
      <div role="status" className="flex flex-wrap items-center gap-2 text-sm">
        <span>
          {what} is ready{build.compressedBytes !== null ? ` (${size(build.compressedBytes)})` : ""}. It stays here for 10 minutes.
        </span>
        <Button variant="outline" size="sm" nativeButton={false} render={<a href={`${builds}&export=${build.id}`} download data-usage="Download record of changes" />}>
          <Download />
          Download
        </Button>
      </div>
    );
  return (
    <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
      <LoaderCircle className="size-4 animate-spin" aria-hidden />
      {what} is being built: {build.step ?? "starting"}.
    </p>
  );
}
