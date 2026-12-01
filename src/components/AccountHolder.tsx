"use client";

import { useState } from "react";
import { TriangleAlert } from "lucide-react";
import { holdsSignIn, providerHasHolder, type AccountWithClients } from "@/lib/domain/clients";
import { failureWords, useDetail } from "@/lib/client-data";
import type { PeoplePayload } from "@/lib/people-view";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import PressRefusal from "./PressRefusal";
import { useWrite } from "./useWrite";

/**
 * A subscription's holder (AFK-1053): the one person whose work it serves.
 * Anthropic's terms keep a Claude subscription to the person it belongs to,
 * so work owned by anyone else waits for an account its owner may use. A
 * paid account has no holder and shows no line. An account no pool holds
 * runs no work whoever holds it, so it asks for no holder (AFK-8557): its
 * "In no pool yet" already says why nothing runs on it.
 */
export function HolderLine({ account }: { account: AccountWithClients }) {
  if (!providerHasHolder(account.provider)) return null;
  if (!account.holder) {
    if (!inSomePool(account)) return null;
    return (
      <p className="flex items-start gap-1 text-2xs text-warning">
        <TriangleAlert className="mt-px size-3 shrink-0" />
        <span>
          {account.provider === "kiro"
            ? "Nobody holds this account yet, so work on it can't start. Name a holder."
            : "Nobody holds this subscription yet, so work on it can't start. Name a holder."}
        </span>
      </p>
    );
  }
  return <p className="text-2xs text-muted-foreground">Held by {account.holder.name}</p>;
}

/** Whether any pool holds the account: All clients', a client's or a product's, as `Serves` lists them. */
function inSomePool(account: AccountWithClients): boolean {
  return account.isDefault || account.clients.length > 0 || account.products.length > 0;
}

/** `/api/accounts/holds`: the account a scope runs on, and what each would hold of its work there. */
export interface AccountHolds {
  current: { id: string; name: string; provider: string; isDefault: boolean };
  clientId: string | null;
  warnings: Record<string, string | null>;
}


const NOBODY = "__nobody";

/**
 * Change a subscription's holder, on a hub: the holder or an Admin at All
 * clients may. The people listed are those who have signed in once, as Add
 * person… lists them.
 */
export function HolderDialog({
  account,
  onClose,
  onSaved,
}: {
  account: AccountWithClients;
  onClose: () => void;
  onSaved: (accounts: AccountWithClients[]) => void;
}) {
  const people = useDetail<PeoplePayload>("/api/people?scope=all").data;
  // The holder or an Admin at All clients: the route checks which itself.
  const send = useWrite("PUT", `/api/accounts/${encodeURIComponent(account.id)}/holder`);
  const [personId, setPersonId] = useState<string>(account.holder?.id ?? NOBODY);
  const [error, setError] = useState<string | null>(null);
  // While the save is out, Save reads Saving…, locked but keeping focus (AFK-10591).
  const [busy, setBusy] = useState(false);
  // A sign-in is its holder's own (AFK-8027): only someone who can sign in there, an Admin at All clients, may hold it.
  const signIn = holdsSignIn(account);
  const candidates = signIn
    ? (people?.people ?? []).filter((r) => r.role?.role === "admin" && !r.pending).map((r) => ({ id: r.person.id, name: r.person.name, email: r.person.email }))
    : [...(people?.candidates ?? [])];
  if (account.holder && !candidates.some((p) => p.id === account.holder!.id)) {
    candidates.unshift({ id: account.holder.id, name: account.holder.name, email: null });
  }
  const items: Record<string, string> = {
    [NOBODY]: "Nobody: no work runs on it",
    ...Object.fromEntries(candidates.map((p) => [p.id, p.email ? `${p.name} · ${p.email}` : p.name])),
  };

  async function save() {
    if (!send) return;
    setBusy(true);
    setError(null);
    const res = await send<{ accounts?: AccountWithClients[]; error?: string }>({ body: { personId: personId === NOBODY ? null : personId } });
    setBusy(false);
    if (!res.ok || !res.data.accounts) return setError(res.line ?? failureWords(res.status, "", ""));
    onSaved(res.data.accounts);
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Who holds {account.name}</DialogTitle>
          <DialogDescription>
            {account.provider === "kiro" ? (
              <>
                A Kiro seat is one person&rsquo;s, and only their work runs on it. Anyone else&rsquo;s work can&rsquo;t
                start until the client picks another account, or it&rsquo;s given to the holder.
              </>
            ) : (
              <>
                A Claude subscription is for one person, and only their work runs on it. Anyone else&rsquo;s work
                can&rsquo;t start until the client picks another account, or it&rsquo;s given to the holder.
              </>
            )}
          </DialogDescription>
          {signIn && (
            <p className="text-xs text-muted-foreground">
              Changing the holder ends the sign-in, and the new holder signs in as themselves.
            </p>
          )}
        </DialogHeader>
        <div className="flex flex-col gap-1">
          <Label className="text-xs text-muted-foreground">Holder</Label>
          <Select items={items} value={personId} onValueChange={(v) => setPersonId(v as string)}>
            <SelectTrigger className="w-full" aria-label="Holder">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Object.entries(items).map(([value, label]) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <PressRefusal line={error} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={save} disabled={busy || !send || personId === (account.holder?.id ?? NOBODY)} focusableWhenDisabled>
            {busy ? "Saving…" : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
