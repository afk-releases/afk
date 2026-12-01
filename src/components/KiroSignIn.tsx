"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { format } from "date-fns/format";
import { Check, Copy } from "lucide-react";
import type { AccountWithClients } from "@/lib/domain/clients";
import { readReply } from "@/lib/client-data";
import { SIGN_IN_ENDED, type SignInView } from "@/lib/kiro-signin-words";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useWrite } from "./useWrite";
import PressRefusal from "./PressRefusal";

/**
 * A Kiro account's sign-in, in Settings (AFK-8027): the states of the plan's
 * *Screens* table, written, not drawn, on the UX manager's call (AFK-8014).
 * afk starts the device flow on the hub and answers at once; the dialog
 * reads each step back by the flow's id until the person has approved it
 * in their own browser and the profiles are listed. Add account › Kiro ›
 * Sign in draws these steps inside `AccountDialog`, and *Sign in again…*
 * in a dialog of its own, below.
 */

/** How often a running flow is read back while it waits on Identity Center. */
const READ_MS = 1_000;

/**
 * A flow started from this dialog, read back while it runs. A press's
 * failure (Start, Save) is `error`, drawn as `role="alert"`; the read-back's,
 * a flow afk no longer holds, is `readFailure`, drawn muted as
 * `role="status"`, since nothing the person pressed failed (AFK-11246).
 */
export function useSignInFlow() {
  const ALL = { kind: "all" } as const;
  const start = useWrite("POST", "/api/accounts/sign-in", ALL);
  const [view, setView] = useState<SignInView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [readFailure, setReadFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const id = view?.id ?? null;
  const finish = useWrite("POST", `/api/accounts/sign-in/${encodeURIComponent(id ?? "none")}`, ALL);
  const running = view?.state === "starting" || view?.state === "code";
  const latest = useRef(id);
  latest.current = id;

  useEffect(() => {
    if (!running || !id) return;
    const read = async () => {
      const res = await fetch(`/api/accounts/sign-in/${encodeURIComponent(id)}`).then(readReply<{ signIn?: SignInView }>, () => null);
      if (latest.current !== id || !res) return;
      if (res.ok) {
        if (res.data.signIn) setView(res.data.signIn);
      } else if (res.status === 404) {
        setView(null);
        setReadFailure(res.line);
      }
    };
    const timer = setInterval(() => void read(), READ_MS);
    return () => clearInterval(timer);
  }, [running, id]);

  const begin = useCallback(
    async (body: Record<string, unknown>) => {
      if (!start) return;
      setError(null);
      setReadFailure(null);
      setBusy(true);
      const res = await start<{ signIn?: SignInView; error?: string }>({ body }).finally(() => setBusy(false));
      if (!res.ok || !res.data.signIn) return setError(res.data.error ?? res.line ?? "afk couldn't start the sign-in.");
      setView(res.data.signIn);
    },
    [start],
  );

  /** Finish at the profiles; the accounts list where it kept the sign-in, else null with the error line set. */
  const end = useCallback(
    async (body: Record<string, unknown>): Promise<AccountWithClients[] | null> => {
      if (!finish) return null;
      setError(null);
      setBusy(true);
      const res = await finish<{ accounts?: AccountWithClients[]; signIn?: SignInView; error?: string }>({ body }).finally(() => setBusy(false));
      if (res.data.signIn) setView(res.data.signIn);
      if (!res.ok || !res.data.accounts) {
        if (!res.data.signIn) setError(res.data.error ?? res.line ?? "afk couldn't keep the sign-in.");
        return null;
      }
      latest.current = null;
      return res.data.accounts;
    },
    [finish],
  );

  // Ended with no step to show: the flow's start was refused, or afk no longer holds it.
  const stopped = !view && (error ?? readFailure) !== null;
  return { view, error, readFailure, stopped, busy, running, canStart: !!start, begin, end };
}

/** The flow's failure lines: a press's beside its control as `role="alert"`, the read-back's muted as `role="status"` (AFK-11246). */
export function SignInFailure({ flow }: { flow: { error: string | null; readFailure: string | null } }) {
  return (
    <>
      <PressRefusal line={flow.error} />
      {flow.readFailure && (
        <p role="status" className="text-xs break-words text-muted-foreground">
          {flow.readFailure}
        </p>
      )}
    </>
  );
}

/** The flow's steps, from Starting to Profiles, and the line it ended with. */
export function SignInSteps({ view, profileArn, onProfile }: { view: SignInView; profileArn: string | null; onProfile: (arn: string) => void }) {
  if (view.state === "starting") return <p className="text-sm text-muted-foreground">Asking Identity Center for a code…</p>;
  if (view.state === "code") {
    return (
      <div className="flex flex-col gap-1.5 text-xs">
        <p>Open this link, sign in as yourself, and enter this code.</p>
        <CodeRow code={view.userCode} />
        <a href={view.link} target="_blank" rel="noreferrer" className="font-mono [overflow-wrap:anywhere] underline underline-offset-2">
          {view.link} ↗
        </a>
        <p className="text-2xs text-muted-foreground">Works until {format(new Date(view.expiresAt), "HH:mm")}.</p>
        <p className="text-2xs text-muted-foreground">Waiting for you to approve it in Identity Center…</p>
      </div>
    );
  }
  if (view.state === "profiles") {
    if (view.profiles.length === 1) {
      const [only] = view.profiles;
      return (
        <p className="text-xs">
          Kiro profile: {only.name} ({only.region})
        </p>
      );
    }
    const items = Object.fromEntries(view.profiles.map((p) => [p.arn, `${p.name} · ${p.region}`]));
    return (
      <div className="flex flex-col gap-1">
        <span className="text-xs text-muted-foreground">Kiro profile</span>
        <Select items={items} value={profileArn ?? ""} onValueChange={(v) => onProfile(v as string)}>
          <SelectTrigger className="w-full" aria-label="Kiro profile">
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
    );
  }
  return <p className="text-xs text-destructive">{SIGN_IN_ENDED[view.ending]}</p>;
}

/** The profile a flow at its profiles finishes on: the one picked, or the only one. */
export function chosenProfile(view: SignInView | null, picked: string | null): string | null {
  if (view?.state !== "profiles") return null;
  if (view.profiles.length === 1) return view.profiles[0].arn;
  return picked && view.profiles.some((p) => p.arn === picked) ? picked : null;
}

/** The user code, in mono, with its own Copy, as `CopyRow` (AppsAndIntegrationsCard) draws a value. */
function CodeRow({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex min-w-0 items-center gap-2">
      <span className="font-mono text-sm tracking-wider">{code}</span>
      <Button variant="ghost" size="xs" aria-label={`${copied ? "Copied" : "Copy"} code`} onClick={() => void navigator.clipboard?.writeText(code).then(() => setCopied(true))}>
        {copied ? <Check /> : <Copy />}
        {copied ? "Copied" : "Copy"}
      </Button>
    </div>
  );
}

/**
 * *Sign in again…* on an account that runs on a sign-in (AFK-8027): its
 * holder's alone, which the ⋯ menu offers only to them. The flow starts as
 * the dialog opens, and its holder's new sign-in replaces the old once they
 * pick the profile.
 */
export function SignInAgainDialog({ account, onClose, onSaved }: { account: AccountWithClients; onClose: () => void; onSaved: (accounts: AccountWithClients[]) => void }) {
  const flow = useSignInFlow();
  const [picked, setPicked] = useState<string | null>(null);
  const started = useRef(false);
  const { begin, canStart } = flow;
  useEffect(() => {
    if (started.current || !canStart) return;
    started.current = true;
    void begin({ accountId: account.id });
  }, [begin, canStart, account.id]);
  const profileArn = chosenProfile(flow.view, picked);
  const ended = flow.view?.state === "ended" || flow.stopped;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Sign in again to {account.name}</DialogTitle>
          <DialogDescription className="text-xs">
            Your new sign-in replaces the one afk holds. Sessions already running keep the old one until they are revived.
          </DialogDescription>
        </DialogHeader>
        {flow.view && <SignInSteps view={flow.view} profileArn={profileArn} onProfile={setPicked} />}
        <SignInFailure flow={flow} />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          {ended ? (
            <Button onClick={() => void begin({ accountId: account.id })} disabled={flow.busy || !canStart}>
              Start again
            </Button>
          ) : (
            <Button
              onClick={async () => {
                const next = profileArn ? await flow.end({ profileArn }) : null;
                if (next) onSaved(next);
              }}
              disabled={flow.busy || !profileArn}
            >
              Save
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
