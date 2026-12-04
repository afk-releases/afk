"use client";

import Link from "next/link";
import { ChipIcon, INLINE_ICON } from "./RefChip";
import { useState } from "react";
import { format } from "date-fns/format";
import { useDetail } from "@/lib/client-data";
import type { KillSwitchAct, KillSwitchStep } from "@/lib/domain/delivery-chains";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import Card from "./SettingsCard";
import Loading from "./Loading";
import { useWrite } from "./useWrite";

/**
 * *Kill switch* in Settings at All clients (AFK-1062): one act that stops
 * the line at once, a second that lets it go, and a drill. Only an Admin at
 * All clients presses them, each with why. Engaged, it says by whom and
 * why, what each step took, and the Dos waiting to be revived, so a suspect
 * one can be ended before release.
 */

interface Payload {
  engaged: KillSwitchAct | null;
  rested: { ref: string; title: string; todoId: string }[];
  history: KillSwitchAct[];
  statedMs: number;
  canEdit: boolean;
}

const STEP_LABEL: Record<KillSwitchStep["step"], string> = {
  gateway: "Gateway refusing",
  sessions: "Sessions stopped",
  landings: "Landings and deliveries refused",
};

const when = (at: string) => format(new Date(at), "d MMM, HH:mm");
const secs = (ms: number) => (ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 1000)} s`);

function Steps({ steps, statedMs }: { steps: KillSwitchStep[]; statedMs: number }) {
  if (steps.length === 0) return <p className="text-2xs text-muted-foreground">Being carried out…</p>;
  return (
    <ul className="flex flex-col gap-0.5">
      {steps.map((s) => (
        <li key={s.step} className="flex items-baseline gap-2 text-2xs">
          <span className="w-52 shrink-0">{STEP_LABEL[s.step]}</span>
          <span className={`w-14 shrink-0 tabular-nums ${s.held ? "" : "text-destructive"}`}>{s.held ? secs(s.ms) : `> ${secs(statedMs)}`}</span>
          <span className="min-w-0 text-muted-foreground">{s.note}</span>
        </li>
      ))}
    </ul>
  );
}

export function KillSwitchCard() {
  const { data, failure, refresh } = useDetail<Payload>("/api/kill-switch");
  const [asking, setAsking] = useState<"engage" | "release" | null>(null);
  const [why, setWhy] = useState("");
  // The act whose write is out: its press reads Drilling…, Engaging… or Releasing… until afk answers.
  const [busy, setBusy] = useState<"engage" | "release" | "drill" | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // An Admin's at All clients, as the route's need says: its acts aren't drawn for anyone else.
  const send = useWrite("POST", "/api/kill-switch", { kind: "all" });

  async function press(act: "engage" | "release" | "drill") {
    if (!send) return;
    setBusy(act);
    setNote(null);
    const res = await send<{ error?: string; act?: KillSwitchAct }>({ body: { act, why } });
    // Engaging…, Releasing… or Drilling… stands until the switch is read back; a failure lifts it at once.
    if (res.ok) await refresh();
    setBusy(null);
    setAsking(null);
    setWhy("");
    if (!res.ok) {
      setNote(res.line);
      refresh();
    } else if (act === "drill") setNote("The drill engaged and released the switch. The timings are in the record below.");
  }

  const stated = data ? Math.round(data.statedMs / 1000) : 60;
  // The engagement in force is shown above, so the record starts before it.
  const record = data ? data.history.filter((a) => a.id !== data.engaged?.id).slice(0, 6) : [];
  return (
    <Card id="kill-switch" label="Kill switch">
      {!data ? (
        <Loading failure={failure} />
      ) : (
        <>
          {data.engaged ? (
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-4">
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-sm text-destructive">Engaged · the line is stopped</span>
                  <p className="text-2xs leading-snug text-muted-foreground">
                    {data.engaged.personName || "An operator"} engaged it at {when(data.engaged.at)}: {data.engaged.why}
                  </p>
                </div>
                {send && (
                  <Button size="sm" onClick={() => setAsking("release")} disabled={busy !== null}>
                    Release…
                  </Button>
                )}
              </div>
              <Steps steps={data.engaged.steps} statedMs={data.statedMs} />
              <div className="flex flex-col gap-0.5">
                <span className="text-2xs font-medium">Revived on release</span>
                {data.rested.length === 0 ? (
                  <p className="text-2xs text-muted-foreground">No Do was stopped mid-work.</p>
                ) : (
                  <>
                    <p className="text-2xs text-muted-foreground">Each of these Dos was stopped mid-work and is revived once the switch is released. Open one and end it first if it shouldn&rsquo;t come back.</p>
                    <ul className="flex flex-col gap-0.5">
                      {data.rested.map((t) => (
                        <li key={t.todoId} className="text-2xs">
                          <Link href={`/todos/${encodeURIComponent(t.ref)}`} className="whitespace-nowrap text-primary hover:underline">
                            <ChipIcon refId={t.ref} className={INLINE_ICON} />
                            {t.ref}
                          </Link>{" "}
                          {t.title}
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
            </div>
          ) : (
            <div className="flex items-center gap-4">
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="text-sm">Stop the whole line at once</span>
                <p className="text-2xs leading-snug text-muted-foreground">
                  For a leak, a hijacked session or a bad release. Within {stated} seconds the gateway refuses every request, every session stops (a Do rests
                  on its todo), and no session can start, land or deliver. Install now still works. Releasing it is a second act, and the Dos it stopped
                  are revived. A drill engages and releases it when no session is live, and records how long each step took.
                </p>
              </div>
              {send && (
                <div className="flex shrink-0 gap-2">
                  <Button size="sm" variant="outline" onClick={() => void press("drill")} disabled={busy !== null} focusableWhenDisabled>
                    {busy === "drill" ? "Drilling…" : "Drill"}
                  </Button>
                  <Button size="sm" variant="destructive" onClick={() => setAsking("engage")} disabled={busy !== null}>
                    Engage…
                  </Button>
                </div>
              )}
            </div>
          )}
          {note && <p className="text-2xs text-muted-foreground">{note}</p>}
          {record.length > 0 && (
            <div className="flex flex-col gap-1.5 border-t border-border pt-2">
              <span className="text-2xs font-medium">Record</span>
              {record.map((a) => (
                <div key={a.id} className="flex flex-col gap-0.5">
                  <p className="text-2xs">
                    {when(a.at)} · {a.drill ? "Drill, " : ""}
                    {a.act === "engage" ? "engaged" : "released"} by {a.personName || "an operator"}
                    <span className="text-muted-foreground"> · {a.why}</span>
                  </p>
                  {a.act === "engage" && a.steps.length > 0 && <Steps steps={a.steps} statedMs={data.statedMs} />}
                </div>
              ))}
            </div>
          )}
        </>
      )}
      <Dialog open={asking !== null} onOpenChange={(open) => !open && setAsking(null)}>
        <DialogContent>
          {asking && (
            <>
              <DialogHeader>
                <DialogTitle>{asking === "engage" ? "Engage the kill switch?" : "Release the kill switch?"}</DialogTitle>
                <DialogDescription>
                  {asking === "engage"
                    ? "Every session stops now, and nothing starts, lands or delivers until an Admin releases it."
                    : "Sessions can start again, and the Dos it stopped are revived."}{" "}
                  Say why. It goes in the record with your name.
                </DialogDescription>
              </DialogHeader>
              <Textarea value={why} onChange={(e) => setWhy(e.target.value)} placeholder="Why" aria-label="Why" rows={3} />
              <DialogFooter>
                <Button variant="outline" onClick={() => setAsking(null)} disabled={busy !== null}>
                  Cancel
                </Button>
                <Button variant={asking === "engage" ? "destructive" : "default"} onClick={() => void press(asking)} disabled={busy !== null || !why.trim()} focusableWhenDisabled>
                  {asking === "engage" ? (busy ? "Engaging…" : "Engage") : busy ? "Releasing…" : "Release"}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </Card>
  );
}
