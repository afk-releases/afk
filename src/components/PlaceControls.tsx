"use client";

import { useState } from "react";
import type { ReleaseGate } from "@/lib/domain/releases";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useWrite } from "./useWrite";
import { usePressFailure } from "./usePressFailure";
import PressRefusal from "./PressRefusal";
import { REASON_MAX, tooLongWords } from "@/lib/typed-bounds";

/* ---------------------------------------------------------------------------
 * What a place on Releases does (AFK-1661): an unmet gate a Production
 * approver may override carries Override, which asks why. Only a Production
 * approver's is recorded, by the route, and the session then delivers again.
 * The workshop's environment controls (Open, Start or Restart, Logs) went
 * with AFK-10549, since no product keeps an integration environment
 * (AFK-10070).
 * ------------------------------------------------------------------------- */

/**
 * Override on an unmet gate's line (AFK-1002, moved here by AFK-1661): a
 * Member sees it, the route records only a Production approver's, and the
 * reason is required. The move's delivery is what is overridden, so a
 * version with no delivery yet offers none. A refusal reads in the form,
 * under its buttons (AFK-11246), and Overriding… stands until the read
 * `onChanged` starts has landed.
 */
export function GateOverride({ productId, deliveryId, gate, onChanged, thing = "version" }: { productId: string; deliveryId: string | null; gate: ReleaseGate; onChanged: () => unknown; /** What goes past the gate, in its words: Releases names a release (AFK-12340). */ thing?: "version" | "release" }) {
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const { failure, saying } = usePressFailure();
  // A Member's of the product, as the route's need says.
  const send = useWrite("POST", `/api/products/${encodeURIComponent(productId)}/deliveries/${encodeURIComponent(deliveryId ?? "")}/override`, productId);
  if (!send) return null;
  const submit = async () => {
    setBusy(true);
    // Unlocked however it ends, a request that never reached afk included.
    try {
      const r = await saying("Couldn't override the gate", send({ body: { gate: gate.key, reason } }));
      if (r.ok) {
        await onChanged();
        setAsking(false);
        setReason("");
      }
    } finally {
      setBusy(false);
    }
  };
  if (!asking) {
    return (
      <Button size="xs" variant="outline" className="ml-4 w-fit" onClick={() => setAsking(true)}>
        Override
      </Button>
    );
  }
  return (
    <form
      className="ml-4 flex flex-col gap-1.5"
      onSubmit={(ev) => {
        ev.preventDefault();
        // Locked but focusable while out, the button no longer stops Enter in the field: busy does.
        if (!busy && reason.trim() && reason.trim().length <= REASON_MAX) void submit();
      }}
    >
      <Input
        autoFocus
        className="h-11 lg:h-7"
        placeholder={`Why this ${thing} may go past it`}
        value={reason}
        onChange={(ev) => setReason(ev.target.value)}
      />
      {tooLongWords(reason.trim().length, REASON_MAX) && <span className="text-xs text-destructive">{tooLongWords(reason.trim().length, REASON_MAX)}</span>}
      <span className="flex gap-1">
        <Button size="xs" type="submit" disabled={busy || !reason.trim() || reason.trim().length > REASON_MAX} focusableWhenDisabled>
          {busy ? "Overriding…" : "Override"}
        </Button>
        <Button size="xs" variant="ghost" type="button" disabled={busy} onClick={() => setAsking(false)}>
          Cancel
        </Button>
      </span>
      <PressRefusal line={failure} />
    </form>
  );
}
