"use client";

import { useState } from "react";
import { accountCredentialNoun, type AccountWithClients } from "@/lib/domain/clients";
import { failureWords } from "@/lib/client-data";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import PressRefusal from "./PressRefusal";
import { useWrite } from "./useWrite";

/**
 * Remove a model account (AFK-8556), asked once: its credential leaves afk
 * for good, and Spend and past sessions keep naming it. Only an Admin at All
 * clients is offered it, on an account nothing uses; the route refuses the
 * rest, naming what uses it, and the refusal shows here.
 */
export default function RemoveAccountDialog({
  account,
  onClose,
  onSaved,
}: {
  account: AccountWithClients;
  onClose: () => void;
  onSaved: (accounts: AccountWithClients[]) => void;
}) {
  const send = useWrite("PATCH", `/api/accounts/${encodeURIComponent(account.id)}`, { kind: "all" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const noun = accountCredentialNoun(account);

  async function remove() {
    if (!send) return;
    setBusy(true);
    setError(null);
    const res = await send<{ accounts?: AccountWithClients[]; error?: string }>({ body: { remove: true } });
    setBusy(false);
    if (!res.ok || !res.data.accounts) return setError(res.line ?? failureWords(res.status, "", ""));
    onSaved(res.data.accounts);
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Remove this model account?</DialogTitle>
          <DialogDescription>
            {account.name}&rsquo;s {noun} leaves afk for good, and no work can run on it again. Spend and past sessions keep naming {account.name}.
          </DialogDescription>
        </DialogHeader>
        <PressRefusal line={error} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy} focusableWhenDisabled>
            Cancel
          </Button>
          <Button variant="destructive" onClick={() => void remove()} disabled={busy || !send} focusableWhenDisabled>
            {busy ? "Removing…" : "Remove"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
