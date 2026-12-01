"use client";

import { useEffect, useId, useRef, useState } from "react";
import { needsYou, type LiveSessionSummary } from "@/lib/domain/sessions";
import { Bell } from "lucide-react";
import { failureLine, readReply } from "@/lib/client-data";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import PressRefusal from "./PressRefusal";

/* Whether this device gets told about sessions. The bell that listed them
   went with AFK-685: what needs you is the Inbox, and a conversation you are
   in that waits on your turn is Explorations' count, which rides
   `/api/status` (AFK-723). The push switch is in the user menu (AFK-978). */

/**
 * Blocked on a human: a permission prompt, or a turn that ended on something
 * only you can move — a question asked in prose, or a stall. See `needsYou`,
 * which is the whole rule; nothing here adds to it, the rest verdict included
 * (AFK-266).
 */
export function isBlocked(s: LiveSessionSummary): boolean {
  return needsYou(s.status, s.rest, s.asks);
}

/* ---------------------------------------------------------------------------
 * Push notifications
 *
 * A screen only says what needs you while you are looking at it, which is
 * the wrong half of the problem: the whole point of a session that blocks on
 * a human is that you are somewhere else. This switch is where a device opts
 * in to being told. It belongs to you and this device, so it is in the user
 * menu (AFK-978): the sidebar's foot on a desk, your own sheet in More on a
 * phone. Settings carried it from AFK-685 until then.
 * ------------------------------------------------------------------------- */

/**
 * What this browser can do about push, in the order the checks fail:
 *
 *  - `insecure` — not a secure context, so a service worker cannot even be
 *    registered. Nothing reaches afk this way today: it binds loopback, so
 *    every origin is localhost or the tailnet's https one. A proxy or a
 *    tunnel in front of it would bring the case back, and the check stays for
 *    that — cut it and a plain-HTTP origin falls through to `unsupported`,
 *    which blames the browser for the origin's fault.
 *  - `install` — iOS only offers push to home-screen apps, so a Safari tab
 *    has no PushManager however secure the origin is.
 *  - `unsupported` — some other browser without the APIs.
 *  - `denied` — the human said no; only the browser's own settings undo that.
 *  - `enabling`, `disabling` — a press's write is out: the switch shows the
 *    stored value, read-only, with Saving… beside it, until afk answers (AFK-10591).
 */
type PushState =
  | "checking"
  | "insecure"
  | "install"
  | "unsupported"
  | "denied"
  | "off"
  | "on"
  | "enabling"
  | "disabling";

/** VAPID keys travel as base64url; `subscribe` wants the bytes. */
/** afk's push key, or a rejection with the line its failure reads in failureLine's words (AFK-4706). */
async function pushKey(): Promise<string> {
  const res = await fetch("/api/push").catch((e: unknown) => e);
  if (!(res instanceof Response)) throw await failureLine(res);
  const reply = await readReply<{ publicKey: string }>(res);
  if (!reply.ok) throw reply.line;
  return reply.data.publicKey;
}

function decodeKey(base64url: string): Uint8Array<ArrayBuffer> {
  const padded = base64url.padEnd(
    base64url.length + ((4 - (base64url.length % 4)) % 4),
    "=",
  );
  const binary = atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * The switch, as a row: a bell, `label` over `caption`, and the switch at
 * the end. Where this browser can't take a push, a note stands in for the
 * caption and the switch goes.
 */
export function PushToggle({
  label,
  caption,
  className = "",
}: {
  /** "Notifications on this device", or "… on this phone" in a phone's sheet. */
  label: string;
  caption: string;
  className?: string;
}) {
  const [state, setState] = useState<PushState>("checking");
  // A press's failure reads under the switch as role="alert" (AFK-11246);
  // the first read's, of this browser or afk's key, as a status.
  const [error, setError] = useState<string | null>(null);
  const [readFailed, setReadFailed] = useState<string | null>(null);
  const publicKey = useRef<string | null>(null);
  // The switch is named by its own label, so its Saving… sits beside it, outside the name (AFK-10591).
  const switchId = useId();

  // Runs when this component first mounts, not on every page load: registering
  // a worker is a side effect and nobody has asked for one until they open
  // the user menu, which mounts this only while it is open.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!window.isSecureContext) return setState("insecure");
      if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
        const ios = /iPad|iPhone|iPod/.test(navigator.userAgent);
        const standalone = window.matchMedia("(display-mode: standalone)").matches;
        return setState(ios && !standalone ? "install" : "unsupported");
      }
      // afk's key, read apart from the browser's push machinery, so its failure reads in failureLine's words
      // rather than the browser's parser's, and leaves the switch to press (AFK-4706).
      let afkSaid: string | null = null;
      try {
        const [registration, key] = await Promise.all([
          navigator.serviceWorker.register("/sw.js", {
            scope: "/",
            // The worker is tiny and never cached content; always take the
            // newest rather than whatever the HTTP cache is holding.
            updateViaCache: "none",
          }),
          pushKey().catch((line: string) => {
            afkSaid = line;
            return null;
          }),
        ]);
        if (cancelled) return;
        // A key read that failed says so, and the switch reads it again when pressed.
        if (afkSaid) setReadFailed(afkSaid);
        publicKey.current = key;
        const existing = await registration.pushManager.getSubscription();
        if (cancelled) return;
        setState(
          existing ? "on" : Notification.permission === "denied" ? "denied" : "off",
        );
      } catch (e) {
        if (!cancelled) {
          setState("unsupported");
          setReadFailed(e instanceof Error ? e.message : String(e));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function enable() {
    setError(null);
    setReadFailed(null);
    // First await in the click handler on purpose: iOS only honours a
    // permission prompt raised directly by a user gesture.
    const permission = await Notification.requestPermission();
    if (permission !== "granted") return setState("denied");
    setState("enabling");
    try {
      const registration = await navigator.serviceWorker.ready;
      // Read again where the first read failed (AFK-4706).
      publicKey.current ??= await pushKey();
      const subscription = await registration.pushManager.subscribe({
        // Not optional: every push must show a notification, which is also
        // what iOS revokes the subscription for failing to do.
        userVisibleOnly: true,
        applicationServerKey: decodeKey(publicKey.current),
      });
      const res = await fetch("/api/push", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(subscription.toJSON()),
      }).catch((e: unknown) => e);
      if (!(res instanceof Response) || !res.ok) {
        setState("off");
        return setError(await failureLine(res));
      }
      setState("on");
    } catch (e) {
      setState("off");
      // A string is afk's key read's failure, in failureLine's words already.
      setError(typeof e === "string" ? e : e instanceof Error ? e.message : String(e));
    }
  }

  async function disable() {
    setError(null);
    setState("disabling");
    try {
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.getSubscription();
      if (subscription) {
        // Tell the server before dropping it locally: the endpoint is the only
        // handle on the row, and unsubscribing first loses it.
        const res = await fetch("/api/push", {
          method: "DELETE",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ endpoint: subscription.endpoint }),
        }).catch((e: unknown) => e);
        if (!(res instanceof Response) || !res.ok) {
          setState("on");
          return setError(await failureLine(res));
        }
        await subscription.unsubscribe();
      }
      setState("off");
    } catch (e) {
      setState("on");
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  const note: Partial<Record<PushState, string>> = {
    insecure:
      "Notifications need an https origin — this one is plain HTTP. Open afk at the hub's https address.",
    install: "Add afk to your Home Screen to let it notify you.",
    unsupported: "This browser can't do push notifications.",
    denied: "Notifications are blocked for this app in your browser settings.",
  };

  const usable = !note[state];
  const saving = state === "enabling" || state === "disabling";
  return (
    <div className={`flex flex-col gap-1 ${className}`}>
      <div className="flex min-h-11 w-full items-center gap-2.5 lg:min-h-0">
        <Label htmlFor={usable ? switchId : undefined} className="flex min-w-0 flex-1 items-center gap-2.5 self-stretch text-left font-normal">
          <Bell className="size-4 shrink-0 text-muted-foreground" />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="text-sm">{label}</span>
            <span className="text-2xs leading-snug text-muted-foreground">{note[state] ?? caption}</span>
          </span>
        </Label>
        {saving && (
          <span role="status" className="text-xs text-muted-foreground">
            Saving…
          </span>
        )}
        {usable && (
          <Switch
            id={switchId}
            // The stored value until afk answers: on while turning off, off while turning on.
            checked={state === "on" || state === "disabling"}
            // No write is out while it checks this browser, so it is only disabled then.
            disabled={state === "checking"}
            readOnly={saving}
            onCheckedChange={(on) => (on ? enable() : disable())}
          />
        )}
      </div>
      {readFailed && <p role="status" className="text-2xs leading-snug text-warning">{readFailed}</p>}
      <PressRefusal line={error} className="text-2xs leading-snug" />
    </div>
  );
}
