"use client";

import { useId, useState } from "react";
import { LoaderCircle, Minus, Plus } from "lucide-react";
import { ROLE_OR_GROUP_LABEL, type ApproverGroup } from "@/lib/domain/delivery-chains";
import { type Actor } from "@/lib/domain/jobs";
import { useDetail } from "@/lib/client-data";
import type { NeededRow } from "@/lib/approvals";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import Card from "./SettingsCard";
import Loading, { ReadFailed } from "./Loading";
import { roleScopeOfKey } from "./SightProvider";
import { useWrite } from "./useWrite";

/**
 * Approvals needed and the Sign-in lock in Settings (AFK-1041, ADR 0079), as
 * *Settings at a product: people, approvers, approvals needed*, *Lowering
 * approvals needed waits for another approver* and *Settings at All clients:
 * sign-in, Entra groups, people* drew them.
 *
 * - **Approvals needed**, at All clients, a client and a product: how many
 *   different people in each approver group must approve, where the
 *   narrowest level wins. A raise is written at once; a lowering asks first,
 *   and waits in the Inbox for a Guardrail approver other than the asker.
 * - **Sign-in**, at All clients on a hub: the identity provider, and *Roles
 *   from ⟨provider⟩ only*, which turns afk's own role grants off. Turning it
 *   on or off waits for a Guardrail approver too.
 *
 * On a Mac there is one person, so every number reads 1, read-only, and
 * there is no Sign-in card.
 */

interface NeededPayload {
  /** The Guardrail approvers here but the reader, whom a lowering waits for. */
  others: string[];
  hub: boolean;
  canEdit: boolean;
  scope: string;
  rows: NeededRow[];
  held: { id: string; group: ApproverGroup; value: number; askedBy: Actor | null; askedByName: string; mine: boolean }[];
}

/** "Production approvals", as the card and its dialog say a group's number. */
function approvalsOf(group: ApproverGroup): string {
  return `${ROLE_OR_GROUP_LABEL[group].replace(/ approver$/, "")} approvals`;
}

/** Where a number comes from, under its group: "Set here · Acme Limited sets 1", "From All clients", "1 by default". */
function fromLine(row: NeededRow): string {
  if (row.setHere) return `Set here · ${row.aboveLabel ? `${row.aboveLabel} sets ${row.above}` : "1 by default above"}`;
  return row.fromLabel ? `From ${row.fromLabel}` : "1 by default";
}

export function ApprovalsNeededCard({ scopeKey, name }: { scopeKey: string; name?: string }) {
  const { data, failure, refresh } = useDetail<NeededPayload>(`/api/approvals-needed?scope=${encodeURIComponent(scopeKey)}`);
  const [lowering, setLowering] = useState<{ row: NeededRow; to: number } | null>(null);
  // The write that is out, and the group it is for: a Raise reads Raising… on its own row, and Ask reads Asking… (AFK-10591).
  const [busy, setBusy] = useState<{ act: "raise" | "lower"; group: ApproverGroup } | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const where = name ?? data?.scope ?? "this scope";
  // The scope's Admin, at the scope the body names, as the route's need says.
  const send = useWrite("POST", "/api/approvals-needed", roleScopeOfKey(scopeKey));

  async function write(act: "raise" | "lower", group: ApproverGroup, value: number) {
    if (!send) return;
    setBusy({ act, group });
    setSaid(null);
    const res = await send<{ error?: string; held?: unknown }>({ body: { scope: scopeKey, group, value } });
    if (!res.ok) {
      setBusy(null);
      setLowering(null);
      setSaid(res.line);
      refresh();
      return;
    }
    // The act's word stands until the count it changed is read back; a failure lifted it at once, above.
    await refresh();
    setBusy(null);
    setLowering(null);
    if (res.data.held) setSaid(`Asked. It stays as it is until another Guardrail approver approves it in their Inbox.`);
  }

  return (
    <Card id="approvals-needed" section="Approvals needed" label="Approvals needed">
      {!data ? (
        <Loading failure={failure} />
      ) : (
        <>
          <p className="text-xs text-muted-foreground">
            {data.hub
              ? `How many different people must approve before a change goes ahead on ${where}. With 2, nobody can get a change through alone. Lowering a number needs approval from a Guardrail approver other than the person asking.`
              : "A Mac has one person, so every approval is theirs and each number stays at 1."}
          </p>
          <ul className="divide-y divide-border">
            {data.rows.map((row) => {
              const held = data.held.find((h) => h.group === row.group);
              const editable = data.hub && data.canEdit && !!send && !held;
              const raising = busy?.act === "raise" && busy.group === row.group;
              return (
                <li key={row.group} className="flex min-h-11 items-center gap-3 py-1.5">
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="text-sm">{ROLE_OR_GROUP_LABEL[row.group]}s</span>
                    <span className="text-2xs text-muted-foreground">
                      {held
                        ? `${held.mine ? "You asked" : `${held.askedByName} asked`} to lower it to ${held.value} · waiting for another Guardrail approver`
                        : data.hub
                          ? `${fromLine(row)} · ${row.holders} ${row.holders === 1 ? "person holds" : "people hold"} it here`
                          : "This Mac"}
                    </span>
                  </div>
                  <div role="group" aria-label={approvalsOf(row.group)} className="flex shrink-0 items-center overflow-hidden rounded-md border border-border">
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Lower ${approvalsOf(row.group)}`}
                      className="rounded-none text-muted-foreground focus-visible:ring-inset"
                      disabled={!editable || busy !== null || row.needed <= 1}
                      onClick={() => setLowering({ row, to: row.needed - 1 })}
                    >
                      <Minus className="size-3.5" strokeWidth={2.5} />
                    </Button>
                    <span aria-live="polite" className="flex min-w-10 items-center justify-center self-stretch border-x border-border font-mono text-sm font-semibold tabular-nums">
                      {row.needed}
                    </span>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={raising ? `Raising ${approvalsOf(row.group)}…` : `Raise ${approvalsOf(row.group)}`}
                      className="rounded-none text-muted-foreground focus-visible:ring-inset"
                      disabled={!editable || busy !== null || row.needed >= 9}
                      focusableWhenDisabled
                      onClick={() => void write("raise", row.group, row.needed + 1)}
                    >
                      {raising ? <LoaderCircle className="size-3.5 animate-spin" strokeWidth={2.5} /> : <Plus className="size-3.5" strokeWidth={2.5} />}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
          {said && <p className="text-2xs text-muted-foreground">{said}</p>}
        </>
      )}
      <Dialog open={lowering !== null} onOpenChange={(open) => !open && setLowering(null)}>
        <DialogContent>
          {lowering && (
            <>
              <DialogHeader>
                <DialogTitle>
                  Lower {approvalsOf(lowering.row.group)} on {where} to {lowering.to}?
                </DialogTitle>
                <DialogDescription>
                  {lowering.to === 1
                    ? `One person could then approve ${lowering.row.group === "production" ? "a delivery to prd" : lowering.row.group === "policy" ? "a policy change" : "a guardrail change"} alone.`
                    : `${lowering.to} different people would then have to approve, rather than ${lowering.row.needed}.`}
                </DialogDescription>
              </DialogHeader>
              <p className="text-sm text-muted-foreground">
                {data?.others.length === 1
                  ? `This needs another Guardrail approver, ${data.others[0]}. It stays at ${lowering.row.needed} until ${data.others[0].split(" ")[0]} approves, and the approval is recorded.`
                  : data?.others.length
                    ? `This needs another Guardrail approver: ${data.others.join(", ")}. It stays at ${lowering.row.needed} until one of them approves in their Inbox, and the approval is recorded.`
                    : `This needs another Guardrail approver, and nobody else is one yet. It stays at ${lowering.row.needed} until someone is, and approves.`}
              </p>
              <DialogFooter>
                <Button variant="outline" onClick={() => setLowering(null)} disabled={busy !== null}>
                  Cancel
                </Button>
                <Button onClick={() => void write("lower", lowering.row.group, lowering.to)} disabled={busy !== null} focusableWhenDisabled>
                  {busy?.act === "lower" ? "Asking…" : data?.others.length === 1 ? `Ask ${data.others[0]}` : "Ask the Guardrail approvers"}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </Card>
  );
}

interface LockPayload {
  hub: boolean;
  provider: string | null;
  on: boolean;
  canEdit: boolean;
  held: { id: string; value: string; askedByName: string; mine: boolean } | null;
}

/** The Sign-in card at All clients, on a hub: the provider, and *Roles from ⟨provider⟩ only*. */
export function SignInCard() {
  const { data, failure, refresh } = useDetail<LockPayload>("/api/sign-in-lock");
  // While the ask is out the switch keeps focus and its stored value, and Asking… shows beside it (AFK-10591).
  const [busy, setBusy] = useState(false);
  // The label names the switch by its id, so the word beside it stays out of the switch's name.
  const switchId = useId();
  const [said, setSaid] = useState<string | null>(null);
  // An Admin's at All clients, as the route's need says (AFK-2034's Verify).
  const send = useWrite("POST", "/api/sign-in-lock", { kind: "all" });
  // A first read that failed says so where the card goes (AFK-9161).
  if (failure !== null) return <ReadFailed failure={failure} name="Sign-in" />;
  // A Mac has no identity provider.
  if (!data?.hub) return null;
  const provider = data.provider ?? "the provider";

  async function ask(on: boolean) {
    if (!send) return;
    setBusy(true);
    setSaid(null);
    const res = await send<{ error?: string }>({ body: { on } });
    setBusy(false);
    setSaid(res.ok ? `Asked. It stays ${data!.on ? "on" : "off"} until another Guardrail approver approves it in their Inbox.` : (res.line));
    refresh();
  }

  return (
    <Card id="sign-in" section="Sign-in" label="Sign-in" action={<span className="rounded border border-border px-2 py-0.5 text-2xs text-muted-foreground">{provider}</span>}>
      <div className="flex items-center gap-3">
        <label htmlFor={switchId} className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-sm">Roles from {provider} only</span>
          <span className="text-2xs leading-snug text-muted-foreground">
            When on, every role comes from a {provider} group, and none can be added in afk. Roles added in afk stop counting at once. Turning this on or off needs
            approval from a Guardrail approver other than you.
          </span>
        </label>
        {busy && (
          <span role="status" className="text-xs text-muted-foreground">
            Asking…
          </span>
        )}
        <Switch id={switchId} checked={data.on} disabled={!send || data.held !== null} readOnly={busy} onCheckedChange={(on) => void ask(on)} />
      </div>
      {data.held && (
        <p className="text-2xs text-muted-foreground">
          {data.held.mine ? "You asked" : `${data.held.askedByName} asked`} to turn it {data.held.value} · waiting for another Guardrail approver.
        </p>
      )}
      {said && <p className="text-2xs text-muted-foreground">{said}</p>}
    </Card>
  );
}
