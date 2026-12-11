"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { format } from "date-fns/format";
import { boardFormat, dayOfKey } from "@/lib/board-calendar";
import { Check, ExternalLink } from "lucide-react";
import { type LeanInboxItem } from "@/lib/domain/activity";
import { accountAnchor, credentialNoun, refuserOf } from "@/lib/domain/clients";
import { credentialName } from "@/lib/account-stop";
import { ROLE_TAB } from "@/lib/domain/sessions";
import { useWrite } from "./useWrite";
import { useInboxReadOnly } from "./inbox-read-only";
import { usePressFailure } from "./usePressFailure";
import PressRefusal from "./PressRefusal";
import { useAppStatus } from "./StatusProvider";
import { SITTING_STAGE } from "./RoleTab";
import RefChip from "./RefChip";
import { Button } from "@/components/ui/button";
import { roleHref } from "@/lib/scope";


/** A ready kick-off's one press, in its pane: *Start the kick-off* (AFK-1955). */
function ReadyPress({ item }: { item: LeanInboxItem }) {
  const router = useRouter();
  const nav = useAppStatus()?.nav;
  const [busy, setBusy] = useState(false);
  // A refusal reads under the press (AFK-11246).
  const { failure, saying } = usePressFailure();
  // Starting a kick-off is a Member's (AFK-1267), as the route's need says.
  const start = useWrite("POST", `/api/products/${encodeURIComponent(item.product?.id ?? "-")}/sittings`, item.product?.id);
  if (item.kind !== "demo" || !item.product || !start) return null;
  const productId = item.product.id;
  // The product manager's own page (AFK-832), by the slug the chrome's read
  // already carries; an archived product isn't in it, and its old link
  // redirects there.
  const slug = nav?.clients.flatMap((c) => c.products).find((p) => p.id === productId)?.slug;
  const stage = slug
    ? `${roleHref(slug, "product_manager")}?session=${SITTING_STAGE}`
    : `/products/${encodeURIComponent(productId)}?tab=${ROLE_TAB.product_manager}&session=${SITTING_STAGE}`;
  return (
    <>
      <Button
        size="sm"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          // The Kick-off card's own Start, then its stage (AFK-446, AFK-521).
          const res = await saying("Could not start the kick-off", start());
          // Starting… stands on success while the stage opens; a refusal lifts it for the line under the press.
          if (!res.ok) setBusy(false);
          else router.push(stage);
        }}
      >
        {busy ? "Starting…" : "Start the kick-off"}
      </Button>
      <PressRefusal line={failure} className="mt-1" />
    </>
  );
}

export function ReadyBody({ item }: { item: LeanInboxItem }) {
  // Its Start gives way in a pane its reader only reads (AFK-13843).
  const readOnly = useInboxReadOnly() !== null;
  return (
    <>
      <p className="text-sm leading-normal">
        The product manager has prepared it. Start the kick-off to go through it together on the Product manager page.
      </p>
      <div>
        {!readOnly && <ReadyPress item={item} />}
      </div>
    </>
  );
}

/**
 * A platform alert's pane: what afk saw, and what to do about it (AFK-792).
 * A command or a path between backticks is set as code (AFK-10028).
 */
export function AlertBody({ item }: { item: LeanInboxItem }) {
  return (
    <>
      {item.alert!.body.map((line) => (
        <p key={line} className="text-sm leading-normal">
          {line.split(/`([^`]+)`/).map((part, i) => (i % 2 ? <code key={i} className="font-mono">{part}</code> : part))}
        </p>
      ))}
    </>
  );
}

/**
 * An account whose own credential holds its work (AFK-1983): what is wrong,
 * what waits, and its one press, to where a credential is pasted or checked.
 */
export function CredentialBody({ item }: { item: LeanInboxItem }) {
  const c = item.credential!;
  // A tab on the release before AFK-8032 sends no noun: its provider's then.
  const credential = { provider: c.provider, noun: c.noun ?? credentialNoun(c.provider), signIn: c.signIn ?? false };
  const holder = c.holder?.name ?? "its holder";
  return (
    <>
      <p className="text-sm leading-normal">
        {c.why === "signedOut" ? (
          <>
            Identity Center ended {c.holder ? <>{c.holder.name}&rsquo;s</> : "the"} sign-in to {c.accountName}, so nothing on it can start. Clients&rsquo;
            work on it waits in place and starts by itself once {holder} signs in again in Settings &rsaquo; Model accounts.
          </>
        ) : c.why === "renewal" ? (
          <>
            afk couldn&rsquo;t renew {c.accountName}&rsquo;s sign-in, so nothing on it can start. Clients&rsquo; work on it waits in place and starts
            by itself at the next renewal that works, every ten minutes, or press Check on it in Settings &rsaquo; Model accounts.
          </>
        ) : (
          <>
            {c.why === "unreadable" ? (
              <>afk couldn&rsquo;t read {c.accountName}&rsquo;s {credentialName(credential)}, so nothing on it can start. </>
            ) : (
              <>
                {refuserOf(c.provider)} refused {c.accountName}&rsquo;s {credential.noun}, so nothing on it can start.{" "}
              </>
            )}
            Work for clients on this account pauses in place rather than failing todo by todo, and resumes by itself once the {credential.noun}{" "}
            works:{" "}
            {credential.signIn ? (
              <>{holder} signs in again in Settings.</>
            ) : (
              <>paste {c.why === "unreadable" ? "one" : "a fresh one"} in Settings, or press Check there if it&rsquo;s already fixed.</>
            )}
          </>
        )}
      </p>
      {c.detail && <p className="border-t border-border pt-2.5 text-xs text-muted-foreground">{c.detail}</p>}
      <div>
        <Link
          href={`/settings#${accountAnchor(c.accountId)}`}
          className="inline-flex h-8 items-center rounded-lg border border-primary px-3 text-sm font-medium hover:bg-muted max-lg:min-h-11"
        >
          Open Model accounts
        </Link>
      </div>
    </>
  );
}

/** Where a reset is pressed: the account's own usage settings on claude.ai, signed in as it (AFK-10638). */
const CLAUDE_USAGE = "https://claude.ai/settings/usage";

/**
 * A subscription's reset to use (AFK-10638), as `LimitBody` is drawn: a
 * paragraph saying why now and how, the work waiting where the guard holds
 * even counting resets, and the one press to Model accounts. afk never
 * presses a reset; its holder does, on claude.ai.
 */
export function ResetBody({ item }: { item: LeanInboxItem }) {
  const reset = item.reset!;
  const name = reset.accountName;
  const back = reset.weekResetsAt ? format(new Date(reset.weekResetsAt), "HH:mm, EEE d MMM") : "its reset";
  const until = dayOfKey(reset.until);
  const claude = (
    <a href={CLAUDE_USAGE} target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-foreground">
      claude.ai
      <ExternalLink aria-hidden className="ml-0.5 inline size-[0.85em] align-[-0.1em]" />
    </a>
  );
  const how = (
    <>
      sign in to {claude} as {name}, open Settings &rsaquo; Usage, press Reset for free, then press it again to confirm
    </>
  );
  const inHand = until ? ` ${reset.held} in hand, usable until ${boardFormat(until, "EEE d MMM")}.` : "";
  return (
    <>
      <p className="text-sm leading-normal">
        {reset.when === "today" ? (
          <>
            {name}&rsquo;s reset can be used only today. Used now, it gives back {reset.percent}% of a week that would reset at {back}: {how}.
          </>
        ) : reset.holds ? (
          <>
            {name} has used the week, which resets at {back}. The other subscriptions&rsquo; room won&rsquo;t last until then at the last 3
            hours&rsquo; rate, so new work waits. A reset gives the week back now: {how}. afk sees it within 15 minutes and starts the work waiting.
            {inHand}
          </>
        ) : (
          <>
            {name} has used the week, which resets at {back}. At the last 3 hours&rsquo; rate, the other subscriptions&rsquo; room won&rsquo;t
            last until then. afk is counting this reset as room, so new work keeps starting; if it isn&rsquo;t used, sessions stop when the room runs
            out. To use it, {how}. afk sees it within 15 minutes.{inHand}
          </>
        )}
      </p>
      {reset.waiting.length > 0 && (
        <div className="border-t border-border pt-2.5">
          <h3 className="mb-1 text-2xs uppercase tracking-wide text-muted-foreground">Waiting · {reset.waiting.length}</h3>
          <ul>
            {reset.waiting.map((t) => (
              <li key={t.ref} className="flex min-w-0 items-center gap-2 py-1 text-sm">
                <RefChip refId={t.ref} />
                <Link href={t.href} className="truncate hover:underline">
                  {t.title}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div>
        <Link
          href="/settings#model-accounts"
          className="inline-flex h-8 items-center rounded-lg border border-primary px-3 text-sm font-medium hover:bg-muted max-lg:min-h-11"
        >
          Open Model accounts
        </Link>
      </div>
    </>
  );
}

/**
 * An account out of usage (AFK-1230): when it resets, the sessions waiting
 * on it, and its one press, to where an account is added or switched.
 */
export function LimitBody({ item }: { item: LeanInboxItem }) {
  const limit = item.limit!;
  return (
    <>
      <p className="text-sm leading-normal">
        {limit.reason ? (
          <>
            Sessions on it stopped, and work waits for another account, or for {format(new Date(limit.until), "HH:mm, EEE d MMM")}, when afk tries the seat
            again.
          </>
        ) : limit.credits ? (
          <>
            {limit.accountName}&rsquo;s credits are used up until {format(new Date(limit.until), "HH:mm, EEE d MMM")}. Sessions on it stopped where they
            were, and resume by themselves when the month of credits resets. To carry on sooner, raise the seat&rsquo;s credits in Kiro and press
            Check on it in Settings &rsaquo; Model accounts, or send the work to another account.
          </>
        ) : (
          <>
            {limit.accountName}&rsquo;s usage window is used up. Sessions on it stopped where they were, and resume by themselves when the window
            resets at {format(new Date(limit.until), "HH:mm, EEE d MMM")}. To carry on sooner, add another model account or move the clients on it
            to one.
          </>
        )}
      </p>
      {limit.sessions.length > 0 && (
        <div className="border-t border-border pt-2.5">
          <h3 className="mb-1 text-2xs uppercase tracking-wide text-muted-foreground">Waiting · {limit.sessions.length}</h3>
          <ul>
            {limit.sessions.map((s) => (
              <li key={s.id} className="flex min-w-0 items-center gap-2 py-1 text-sm">
                {s.ref && <RefChip refId={s.ref} />}
                {s.href ? (
                  <Link href={s.href} className="truncate hover:underline">
                    {s.title}
                  </Link>
                ) : (
                  <span className="truncate">{s.title}</span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      <div>
        <Link
          href="/settings#model-accounts"
          className="inline-flex h-8 items-center rounded-lg border border-primary px-3 text-sm font-medium hover:bg-muted max-lg:min-h-11"
        >
          Open Model accounts
        </Link>
      </div>
    </>
  );
}

