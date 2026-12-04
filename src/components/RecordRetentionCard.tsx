"use client";

import { useState } from "react";
import { useDetail } from "@/lib/client-data";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import Card from "./SettingsCard";
import Loading from "./Loading";
import { useWrite } from "./useWrite";

/**
 * *Record retention* in Settings at All clients (AFK-1063): how many months
 * of the record this installation keeps. Keep everything is the default,
 * since the line reads its own history. Keeping less deletes old months of
 * session events and closed todos' CLI logs for good, so on a hub it waits
 * for a Guardrail approver other than the asker; keeping more is at once.
 */

interface RetentionPayload {
  hub: boolean;
  months: number | null;
  min: number;
  max: number;
  canEdit: boolean;
  held: { id: string; months: number | null; askedByName: string; mine: boolean } | null;
}

const KEEP = "keep";
const CHOICES = [3, 6, 12, 24, 36, 60, 120];

function said(months: number | null): string {
  return months === null ? "Keep everything" : months % 12 === 0 && months >= 12 ? `${months / 12} year${months === 12 ? "" : "s"}` : `${months} months`;
}

export function RecordRetentionCard() {
  const { data, failure, refresh } = useDetail<RetentionPayload>("/api/record-retention");
  const [shortening, setShortening] = useState<number | null>(null);
  // The write that is out: a pick reads Saving… beside the picker, the dialog's press its own word, until afk answers.
  const [busy, setBusy] = useState<"pick" | "dialog" | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // An Admin's at All clients, as the route's need says; anyone else reads the value in a disabled picker.
  const send = useWrite("POST", "/api/record-retention", { kind: "all" });

  async function write(months: number | null, from: "pick" | "dialog") {
    if (!send) return;
    setBusy(from);
    setNote(null);
    const res = await send<{ error?: string; held?: unknown }>({ body: { months } });
    // The act's word stands until the retention is read back; a failure lifts it at once.
    if (res.ok) await refresh();
    setBusy(null);
    setShortening(null);
    if (!res.ok) {
      setNote(res.line);
      refresh();
    } else if (res.data.held) setNote("Asked. Nothing in the record changes until another Guardrail approver approves it in their Inbox.");
  }

  function choose(v: string) {
    const months = v === KEEP ? null : Number(v);
    if (!data || months === data.months) return;
    const shortens = months !== null && (data.months === null || months < data.months);
    if (shortens) setShortening(months);
    else void write(months, "pick");
  }

  return (
    <Card id="record-retention" section="Record retention" label="Record retention">
      {!data ? (
        <Loading failure={failure} />
      ) : (
        <>
          <div className="flex items-center gap-4">
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-sm">Keep the record for</span>
              <p className="text-2xs leading-snug text-muted-foreground">
                The line reads this record to answer questions and improve, so afk deletes nothing unless you say otherwise. Set a time and, each day, whole
                months of session events older than that are deleted, with the CLI logs of todos that have closed. Sessions and todos stay. The gateway log has
                a separate 90-day limit.
                {data.hub ? " Keeping less needs a Guardrail approver other than you." : ""}
              </p>
            </div>
            <Select
              items={{ [KEEP]: "Keep everything", ...Object.fromEntries(CHOICES.map((m) => [String(m), said(m)])) }}
              value={data.months === null ? KEEP : String(data.months)}
              onValueChange={(v) => choose(v as string)}
              disabled={!send || data.held !== null}
              readOnly={busy !== null}
            >
              <SelectTrigger size="sm" aria-label="Keep the record for">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={KEEP}>Keep everything</SelectItem>
                {CHOICES.map((m) => (
                  <SelectItem key={m} value={String(m)}>
                    {said(m)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {busy === "pick" && (
              <span role="status" className="text-xs text-muted-foreground">
                Saving…
              </span>
            )}
          </div>
          {data.held && (
            <p className="text-2xs text-muted-foreground">
              {data.held.mine ? "You asked" : `${data.held.askedByName} asked`} to keep {said(data.held.months).toLowerCase()} · waiting for another Guardrail approver.
            </p>
          )}
          {note && <p className="text-2xs text-muted-foreground">{note}</p>}
        </>
      )}
      <Dialog open={shortening !== null} onOpenChange={(open) => !open && setShortening(null)}>
        <DialogContent>
          {shortening !== null && (
            <>
              <DialogHeader>
                <DialogTitle>Keep the record for {said(shortening).toLowerCase()}?</DialogTitle>
                <DialogDescription>
                  Each day, months of session events older than that are deleted, with the CLI logs of todos that have closed. They can&rsquo;t be brought back.
                </DialogDescription>
              </DialogHeader>
              {data?.hub && (
                <p className="text-sm text-muted-foreground">This needs a Guardrail approver other than you, and nothing in the record changes until one approves.</p>
              )}
              <DialogFooter>
                <Button variant="outline" onClick={() => setShortening(null)} disabled={busy !== null}>
                  Cancel
                </Button>
                <Button onClick={() => void write(shortening, "dialog")} disabled={busy !== null} focusableWhenDisabled>
                  {busy === "dialog" ? (data?.hub ? "Asking…" : "Keeping…") : data?.hub ? "Ask the Guardrail approvers" : `Keep ${said(shortening).toLowerCase()}`}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </Card>
  );
}
