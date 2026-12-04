"use client";

import { useState } from "react";
import { useDetail } from "@/lib/client-data";
import { Switch } from "@/components/ui/switch";
import Card from "./SettingsCard";
import { ReadFailed } from "./Loading";
import { useWrite } from "./useWrite";

interface ClickOpsPayload {
  on: boolean;
  /** Whether declared platforms are on (AFK-11816). */
  declared?: boolean;
  canEdit: boolean;
}

/**
 * The Click ops card at All clients (AFK-10220, decision 35 of the click
 * ops plan): one switch, copying the Sign-in card's row (`SignInCard`), off
 * as afk ships it. While it is off no click op is approved and afk's
 * browser starts for none; an Admin at All clients turns it on or off at
 * once, and the record says who.
 */
export function ClickOpsCard() {
  const { data, failure, refresh } = useDetail<ClickOpsPayload>("/api/click-ops");
  const [busy, setBusy] = useState<"on" | "declared" | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const send = useWrite("POST", "/api/click-ops", { kind: "all" });
  if (failure !== null) return <ReadFailed failure={failure} name="Click ops" />;
  if (!data) return null;

  async function turn(which: "on" | "declared", on: boolean) {
    if (!send) return;
    setBusy(which);
    setSaid(null);
    const res = await send<{ error?: string }>({ body: { [which]: on } });
    // The switch's word stands until the setting is read back; a failure lifts it at once.
    if (res.ok) await refresh();
    setBusy(null);
    if (!res.ok) {
      setSaid(res.line);
      refresh();
    }
  }
  const locked = !send || !data.canEdit || busy !== null;

  return (
    <Card id="click-ops" section="Click ops" label="Click ops">
      <label className="flex items-center gap-3">
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-sm">Click ops</span>
          <span className="text-2xs leading-snug text-muted-foreground">
            When on, a person who approves a click op has afk do it in afk&apos;s own browser, signed in by them. When off, nothing is approved and afk&apos;s browser starts for none: a person does each click op by hand from the steps.
          </span>
        </span>
        <Switch checked={data.on} disabled={locked} onCheckedChange={(on) => void turn("on", on)} />
      </label>
      {busy === "on" && <p className="text-2xs text-muted-foreground">{data.on ? "Turning click ops off…" : "Turning click ops on…"}</p>}
      <DeclaredRow on={data.on} declared={data.declared} locked={locked} busy={busy === "declared"} turn={(on) => void turn("declared", on)} />
      {said && <p role="alert" className="text-2xs text-destructive">{said}</p>}
    </Card>
  );
}

/**
 * The card's second row (AFK-11816, row S1 of AFK-11782's plan): the
 * declared-platforms switch, off as afk ships it, and disabled while click
 * ops are off, saying so.
 */
function DeclaredRow({ on, declared = false, locked, busy, turn }: { on: boolean; declared?: boolean; locked: boolean; busy: boolean; turn: (on: boolean) => void }) {
  return (
    <>
      <label className="flex items-center gap-3">
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-sm">Declared platforms</span>
          <span className="text-2xs leading-snug text-muted-foreground">
            When on, a click op may act on a platform a product or a client declared, once the Security lead approved it. When off, afk refuses such a click op at Approve, and a person does it by hand from the steps.
          </span>
          {!on && <span className="text-2xs leading-snug text-muted-foreground">Turn click ops on first.</span>}
        </span>
        <Switch checked={declared} disabled={locked || !on} onCheckedChange={turn} />
      </label>
      {busy && <p className="text-2xs text-muted-foreground">{declared ? "Turning declared platforms off…" : "Turning declared platforms on…"}</p>}
    </>
  );
}
