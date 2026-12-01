"use client";

import { useState } from "react";
import type { AccountWithClients } from "@/lib/domain/clients";
import { failureWords } from "@/lib/client-data";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import PressRefusal from "./PressRefusal";
import { useWrite } from "./useWrite";

/**
 * A Claude subscription's resets in hand (AFK-10638), off the account's ⋯
 * menu as Budgets… is: how many full resets Anthropic has granted it that
 * haven't been used, and the last day they can be used. afk counts them as
 * room in the meter guard until that day starts, London time, and asks the
 * holder to use one when it gains most. An Admin at All clients' to save.
 */
export default function ResetsDialog({
  account,
  onClose,
  onSaved,
}: {
  account: AccountWithClients;
  onClose: () => void;
  onSaved: (accounts: AccountWithClients[]) => void;
}) {
  const held = account.resets?.held ?? 0;
  const [count, setCount] = useState(held > 0 ? String(held) : "");
  const [until, setUntil] = useState(held > 0 ? (account.resets?.until ?? "") : "");
  const [error, setError] = useState<string | null>(null);
  // While the save is out, Save reads Saving…, locked but keeping focus (AFK-10591).
  const [busy, setBusy] = useState(false);
  // An Admin's at All clients, as the route's need says.
  const send = useWrite("PATCH", `/api/accounts/${encodeURIComponent(account.id)}`, { kind: "all" });
  const holder = account.holder?.name ?? "the Admins";

  async function save() {
    if (!send) return;
    setBusy(true);
    setError(null);
    const res = await send<{ accounts?: AccountWithClients[]; error?: string }>({ body: { resets: { held: count, until } } });
    setBusy(false);
    if (!res.ok || !res.data.accounts) return setError(res.line ?? failureWords(res.status, "", ""));
    onSaved(res.data.accounts);
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Resets for {account.name}</DialogTitle>
          <DialogDescription>
            Resets Anthropic has given this subscription that haven&rsquo;t been used. afk counts them as room, so new work starts rather than
            waiting for the week to reset, and tells {holder} when using one gains most. A reset is used on claude.ai, signed in as {account.name}.
          </DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-[7rem_minmax(0,1fr)] items-center gap-x-3 gap-y-2.5">
          <label htmlFor="resets-held" className="text-sm font-medium">
            Resets held
          </label>
          <Input
            id="resets-held"
            type="number"
            min={0}
            step={1}
            inputMode="numeric"
            className="w-24"
            placeholder="None"
            disabled={!send}
            value={count}
            onChange={(e) => setCount(e.target.value)}
          />
          <label htmlFor="resets-until" className="text-sm font-medium">
            Usable until
          </label>
          <Input
            id="resets-until"
            type="date"
            className="w-full max-w-44"
            aria-describedby="resets-until-help"
            disabled={!send}
            value={until}
            onChange={(e) => setUntil(e.target.value)}
          />
          <p id="resets-until-help" className="col-start-2 text-xs text-muted-foreground">
            The last day the offer allows. afk counts them until that day starts, London time, then asks for them to be used that day.
          </p>
        </div>
        <PressRefusal line={error} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={save} disabled={busy || !send} focusableWhenDisabled>
            {busy ? "Saving…" : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
