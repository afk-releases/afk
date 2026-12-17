"use client";

import { formatDistanceToNowStrict } from "date-fns/formatDistanceToNowStrict";
import { useDetail } from "@/lib/client-data";
import type { VulnerabilitiesCardView, VulnerabilityScanSummary } from "@/lib/domain/security-reviews";
import { Badge } from "@/components/ui/badge";
import Loading from "./Loading";
import { Card } from "./OverviewCard";

const SEVERITY_CLASS: Record<string, string> = {
  CRITICAL: "bg-destructive-soft text-destructive",
  HIGH: "bg-warning-soft text-warning",
};

/** The sources a line names, and how many more it was sent no name for: `: a, b, and 3 more`, or nothing where it names none. */
function named(count: number, names: string[]): string {
  if (names.length === 0) return "";
  const more = count - names.length;
  return `: ${names.join(", ")}${more > 0 ? `, and ${more} more` : ""}`;
}

/** The sources whose scan failed, in warning, and apart from them those whose image is gone from the registry, muted (AFK-14347). */
function ScanLines({ scans }: { scans: VulnerabilityScanSummary }) {
  return (
    <>
      {scans.failed > 0 && (
        <p className="text-xs text-warning">
          {scans.failed} source{scans.failed === 1 ? "" : "s"} could not be scanned{named(scans.failed, scans.failedSources)}.
        </p>
      )}
      {scans.gone > 0 && (
        <p className="text-xs text-muted-foreground">
          {scans.gone === 1 ? "1 source's image is" : `${scans.gone} sources' images are`} gone from the registry{named(scans.gone, scans.goneSources)}.
        </p>
      )}
    </>
  );
}

/**
 * The security lead's vulnerability monitor on its page (AFK-992): the open
 * findings, the worst first, with the role's triage beside each, and when
 * each source was last scanned — a source whose scan failed says so, since
 * it is unknown rather than clean, and one whose image is gone from the
 * registry is said apart from those, in muted text (AFK-14347).
 */
export default function VulnerabilitiesCard({ productId }: { productId: string }) {
  // Only what it draws (AFK-3567): the open count, the worst few, and the scans summed up.
  const { data, failure } = useDetail<VulnerabilitiesCardView>(
    `/api/products/${encodeURIComponent(productId)}/vulnerabilities?view=card`,
  );
  // Drawn on every visit, so its head stands while the read is out (AFK-9051).
  if (!data) {
    return (
      <Card label="Vulnerability monitor">
        <Loading failure={failure} name="Vulnerability monitor" />
      </Card>
    );
  }
  const { open, findings, scans } = data;
  const last = scans.newest;
  return (
    <Card label="Vulnerability monitor">
      <p className="text-sm text-muted-foreground">
        {last === null
          ? "Not scanned yet: it scans once a day while the security lead is on."
          : `Last scanned ${formatDistanceToNowStrict(new Date(last), { addSuffix: true })}, ${scans.sources} source${scans.sources === 1 ? "" : "s"}. ${
              open === 0 ? "Nothing open at HIGH or above." : `${open} open.`
            }`}
      </p>
      {findings.length > 0 && (
        <ul className="flex flex-col gap-1.5">
          {findings.map((f) => (
            <li key={f.id} className="flex flex-wrap items-center gap-2 text-sm">
              <Badge className={SEVERITY_CLASS[f.severity] ?? "bg-secondary text-foreground"}>{f.severity}</Badge>
              <span className="font-mono text-xs">{f.package} {f.installedVersion}</span>
              <span className="text-muted-foreground">{f.advisory}</span>
              <span className="text-xs text-muted-foreground">{f.source}</span>
              <span className="ml-auto text-xs text-muted-foreground">{f.triage ?? "untriaged"}</span>
            </li>
          ))}
          {open > findings.length && (
            <li className="text-xs text-muted-foreground">and {open - findings.length} more — the security lead reads them all with read_vulnerabilities.</li>
          )}
        </ul>
      )}
      <ScanLines scans={scans} />
    </Card>
  );
}
