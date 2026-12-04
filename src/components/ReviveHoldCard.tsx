"use client";

import { useState } from "react";
import { format } from "date-fns/format";
import { useDetail } from "@/lib/client-data";
import type { ReviveHold } from "@/lib/revive-hold";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import Card from "./SettingsCard";
import { useWrite } from "./useWrite";
import { ReadFailed } from "./Loading";

/**
 * *Revives held* in Settings at All clients (AFK-3342): shown only while a
 * restored board holds its revives until its transcripts are carried. It
 * says why, and names each session a carry couldn't keep. An Admin at All
 * clients may release it early, with why, which goes in Audit.
 */

interface Payload {
  hold: (ReviveHold & { titles: Record<string, string> }) | null;
}

function headline(hold: ReviveHold): string {
  if (hold.pending) return "No session is revived until its transcript is carried";
  const n = hold.uncarried.length;
  return n === 1 ? "1 session held: its transcript wasn't carried" : `${n} sessions held: their transcripts weren't carried`;
}

export function ReviveHoldCard() {
  const { data, failure, refresh } = useDetail<Payload>("/api/revive-hold");
  const [asking, setAsking] = useState(false);
  const [why, setWhy] = useState("");
  // Set while the release's write is out: Release reads Releasing… and locks, keeping focus, until afk answers (AFK-10591).
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const send = useWrite("POST", "/api/revive-hold", { kind: "all" });

  async function release() {
    if (!send) return;
    setBusy(true);
    setNote(null);
    const res = await send<{ error?: string }>({ body: { act: "release", why } });
    // Releasing… stands until the hold is read back; a failure lifts it at once.
    if (res.ok) await refresh();
    setBusy(false);
    setAsking(false);
    setWhy("");
    if (!res.ok) {
      setNote(res.line);
      refresh();
    }
  }

  // Drawn only while revives are held; a first read that failed says so where the card goes (AFK-9161).
  if (failure !== null) return <ReadFailed failure={failure} name="The revive hold" />;
  const hold = data?.hold;
  if (!hold) return null;
  return (
    <Card id="revive-hold" label="Revives held">
      <div className="flex items-center gap-4">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-sm text-warning">
            {headline(hold)}
          </span>
          <p className="text-2xs leading-snug text-muted-foreground">
            Since {format(new Date(hold.since), "d MMM, HH:mm")}: {hold.why}. A revive without its transcript starts a fresh conversation, so afk holds back rests,
            messages and Start. Fresh starts still go. The transcript carry releases them once it finishes.
          </p>
        </div>
        {send && (
          <Button size="sm" onClick={() => setAsking(true)} disabled={busy}>
            Release…
          </Button>
        )}
      </div>
      {hold.uncarried.length > 0 && (
        <ul className="flex flex-col gap-0.5">
          {hold.uncarried.map((u) => (
            <li key={u.session} className="text-2xs">
              {hold.titles[u.session] ?? u.session}
              <span className="text-muted-foreground"> · {u.why}</span>
            </li>
          ))}
        </ul>
      )}
      {note && <p className="text-2xs text-muted-foreground">{note}</p>}
      <Dialog open={asking} onOpenChange={(open) => !open && setAsking(false)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Release the held revives?</DialogTitle>
            <DialogDescription>
              Every held session can be revived again. One whose transcript isn&rsquo;t on this board loses its conversation and starts afresh. Say why.
              It goes in Audit with your name.
            </DialogDescription>
          </DialogHeader>
          <Textarea value={why} onChange={(e) => setWhy(e.target.value)} placeholder="Why" aria-label="Why" rows={3} />
          <DialogFooter>
            <Button variant="outline" onClick={() => setAsking(false)} disabled={busy}>
              Cancel
            </Button>
            <Button onClick={() => void release()} disabled={busy || !why.trim()} focusableWhenDisabled>
              {busy ? "Releasing…" : "Release"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
