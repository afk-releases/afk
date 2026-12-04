"use client";

import { useState } from "react";
import { format } from "date-fns/format";
import { useDetail } from "@/lib/client-data";
import { Switch } from "@/components/ui/switch";
import Loading from "./Loading";
import { Card } from "./OverviewCard";
import RefChip from "./RefChip";
import { useWrite } from "./useWrite";

interface GuardrailPage {
  hold: boolean;
  recent: { id: string; ref: string; title: string; outcome: "approved" | "declined"; byRole: boolean; rule: string | null; at: string }[];
  widenings: { id: string; ref: string; title: string; trust: { ref: string; title: string } | null }[];
}

/**
 * Held guardrail changes on the Security lead's page (AFK-1004, ADR 0081 as
 * amended by AFK-2863): the product's hold, the role's last few verdicts
 * with the rule each rests on, and any change waiting on the user's answer
 * to a widening of the standard. Nobody approves a change here: the Security
 * lead's verdict is final. Turning the hold off is held for another
 * Guardrail approver on a hub, and says so.
 */
export default function GuardrailCard({ productId }: { productId: string }) {
  const url = `/api/products/${encodeURIComponent(productId)}/guardrails`;
  const { data, refresh, failure } = useDetail<GuardrailPage>(url);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  // The switch is an Admin's of the product; a Member reads where it stands (AFK-2034).
  const patch = useWrite("PATCH", url, productId);
  // Drawn on every visit, so its head stands while the read is out (AFK-9051).
  if (!data) {
    return (
      <Card label="Guardrail changes">
        <Loading failure={failure} name="Guardrail changes" />
      </Card>
    );
  }

  async function flip(on: boolean) {
    if (!patch) return;
    setBusy(true);
    setSaid(null);
    const res = await patch<{ error?: string; held?: unknown }>({ body: { which: "hold", on } });
    if (!res.ok) {
      setBusy(false);
      return setSaid(res.line);
    }
    // The act's word stands until the hold is read back.
    await refresh();
    setBusy(false);
    if (res.status === 202) setSaid("That needs another Guardrail approver in the Inbox.");
  }

  return (
    <Card label="Guardrail changes">
      <div className="flex items-start gap-3">
        <div className="flex-1">
          <p className="text-sm font-medium">Hold guardrail changes</p>
          <p className="text-xs text-muted-foreground">
            A landing that changes a file fencing sessions waits for the Security lead&apos;s verdict under the Security standard. Only a change
            the standard can&apos;t accept yet comes to you, as an amendment to the standard.
          </p>
        </div>
        {/* While the write is out the switch keeps focus and its stored value, and says so beside it (AFK-10591). */}
        {busy && (
          <span role="status" className="text-xs text-muted-foreground">
            Saving…
          </span>
        )}
        <Switch aria-label="Hold guardrail changes" checked={data.hold} disabled={!patch} readOnly={busy} onCheckedChange={(on) => void flip(on)} />
      </div>
      {said && <p className="text-xs text-muted-foreground">{said}</p>}
      {data.widenings.length > 0 && (
        <ul className="flex flex-col" aria-label="Waiting on your answer">
          {data.widenings.map((w) => (
            <li key={w.id} className="flex items-center gap-2 border-t border-border py-2 text-sm">
              <span className="rounded-sm bg-warning-soft px-1.5 py-px text-2xs text-warning">Waiting on you</span>
              <RefChip refId={w.ref} />
              <span className="min-w-0 flex-1 truncate">{w.title}</span>
              {w.trust && (
                <span className="flex min-w-0 items-center gap-1 text-2xs text-muted-foreground">
                  amendment <RefChip refId={w.trust.ref} />
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {data.recent.length > 0 && (
        <ul className="flex flex-col" aria-label="Last verdicts">
          {data.recent.map((r) => (
            <li key={r.id} className="flex items-center gap-2 border-t border-border py-2 text-sm">
              <span className={`rounded-sm px-1.5 py-px text-2xs ${r.outcome === "approved" ? "bg-success-soft text-success" : "bg-destructive-soft text-destructive"}`}>
                {r.outcome === "approved" ? "Approved" : "Declined"}
              </span>
              <RefChip refId={r.ref} />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate">{r.title}</span>
                <span className="truncate text-2xs text-muted-foreground">
                  {r.byRole ? (r.rule ?? "No rule named") : "Widening declined"}
                </span>
              </span>
              <span className="text-2xs text-muted-foreground">{format(new Date(r.at), "d MMM")}</span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
