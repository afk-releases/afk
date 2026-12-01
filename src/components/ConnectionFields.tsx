"use client";

import { BookOpen, Check, Code, Rocket, Ticket, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { format } from "date-fns/format";
import type { ConnectionKind, ConnectionTool } from "@/lib/connections/types";

/**
 * What a client's connections and a product's uses show alike (AFK-2649,
 * AFK-9810): a kind's label and icon, when a credential lapses, and what a
 * check found, or why it refused.
 */

/** What a check route says it found. */
export interface ConnectionChecked {
  place: string;
  /** Whose the key is: `unnamed` where the host doesn't name a token's owner (AFK-9786). */
  identity?: { kind: string };
  identityLine: string;
  /** A provider's instant, or the date alone a person typed (AFK-10616). */
  lapsesAt: string | null;
  public: boolean;
}

export const KIND_LABEL: Record<ConnectionKind, string> = { code: "Code", tracker: "Tracker", wiki: "Wiki", deliver: "Delivery" };

export function KindIcon({ kind }: { kind: ConnectionKind }) {
  const Icon = kind === "code" ? Code : kind === "tracker" ? Ticket : kind === "deliver" ? Rocket : BookOpen;
  return <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />;
}

/** Whether a tool connects through afk's reader App on GitHub (AFK-2650). */
export function isGitHub(tool: ConnectionTool): boolean {
  return tool === "github" || tool === "github-issues";
}

/**
 * When a lapse falls, as a calendar day where its reader is: a date alone,
 * as a person typed it, is that date in every zone (AFK-10616), and a
 * provider's instant is the day it falls on here.
 */
function lapseDay(lapsesAt: string): Date {
  const typed = /^(\d{4})-(\d{2})-(\d{2})$/.exec(lapsesAt);
  return typed ? new Date(Number(typed[1]), Number(typed[2]) - 1, Number(typed[3])) : new Date(lapsesAt);
}

/** "renew by 3 Feb 2027", or that the date is owed. afk's reader App on GitHub has nothing to renew (AFK-2650), nor afk's GitHub App (AFK-9812), nor afk's Vercel integration (AFK-9817), nor a deploy key (AFK-9811). */
export function lapseWords(lapsesAt: string | null, tool?: ConnectionTool, identityKind?: string): string {
  if (lapsesAt) return `renew by ${format(lapseDay(lapsesAt), "d MMM yyyy")}`;
  return identityKind === "key" || (tool && (isGitHub(tool) || tool === "github-app" || identityKind === "integration")) ? "nothing to renew" : "no lapse date yet";
}

/** One key a host shows, as a check sends it. */
export interface ShownKey {
  type: string;
  fingerprint: string;
  line: string;
}

/** A host key as a row shows it: `ed25519 SHA256:…`. */
export const keyLabel = (k: Pick<ShownKey, "type" | "fingerprint">) => `${k.type.replace(/^ssh-/, "")} ${k.fingerprint}`;

/** The key to offer for confirming: ed25519 first, as ssh prefers it. */
export function offeredKey(keys: ShownKey[]): ShownKey | null {
  const order = ["ssh-ed25519", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521", "ssh-rsa"];
  const rank = (k: ShownKey) => (order.includes(k.type) ? order.indexOf(k.type) : order.length);
  return [...keys].sort((a, b) => rank(a) - rank(b))[0] ?? null;
}

/** Who a connection signs in as, on its row: a deploy key's line is its host's key (AFK-9811). */
export function whoWords(c: { deployKey?: boolean; hostKey?: { type: string; fingerprint: string } | null; identityLine: string }): string {
  if (!c.deployKey) return c.identityLine;
  return c.hostKey ? `host key ${keyLabel(c.hostKey)} confirmed` : "host key not confirmed yet";
}

/**
 * What a deploy key's Check found of its host's keys (AFK-9811), in Another
 * host's words: a key not trusted yet, or one that changed, for the
 * client's Admin to compare and confirm, or that the host showed none afk
 * could read. Nothing shows where the pinned key still matches.
 */
export function HostKeyBox({
  host,
  keys,
  pinned,
  pin,
  busy,
  confirmed,
  onConfirm,
}: {
  host: string;
  keys: ShownKey[];
  pinned: "none" | "matches" | "changed";
  pin: { type: string; fingerprint: string } | null;
  busy?: boolean;
  /** The key confirmed already, in a dialog that pins it at Connect. */
  confirmed?: string | null;
  onConfirm: ((key: ShownKey) => void) | null;
}) {
  if (pinned === "matches") return null;
  const shown = offeredKey(keys);
  if (confirmed && shown?.line === confirmed) {
    return <CheckLine line={`Host key ${keyLabel(shown)} confirmed: afk pins it when you connect.`} />;
  }
  return (
    <div className="flex flex-col items-start gap-2 rounded-md border border-warning bg-warning-soft px-2.5 py-2 text-xs" role="status">
      {!shown ? (
        <span>{host} showed no key afk could read.</span>
      ) : (
        <>
          <span className="min-w-0 wrap-anywhere">
            {pinned === "changed" && pin ? (
              <>
                Host key changed: it shows <span className="font-mono">{keyLabel(shown)}</span>, and afk pinned <span className="font-mono">{keyLabel(pin)}</span>. Nothing is
                fetched or pushed until you confirm the new key, so check it with {host}&apos;s administrator first.
              </>
            ) : (
              <>
                Host key <span className="font-mono">{keyLabel(shown)}</span> — not trusted yet. Compare it with the fingerprint {host}&apos;s administrator publishes before
                confirming.
              </>
            )}
          </span>
          {onConfirm && (
            <Button size="sm" disabled={busy} onClick={() => onConfirm(shown)}>
              {busy ? "Confirming…" : pinned === "changed" ? "Confirm the new key" : "Confirm this key"}
            </Button>
          )}
        </>
      )}
    </div>
  );
}

/** A check's result: who afk is there, or why it was refused. */
export function CheckResult({ checked, error, tool }: { checked?: ConnectionChecked | null; error?: string | null; tool?: ConnectionTool }) {
  if (error) return <CheckLine error={error} />;
  if (!checked) return null;
  // A deploy key's Check reads its host's keys, which the dialog shows beside this (AFK-9811).
  if (checked.identity?.kind === "key") return <CheckLine line={`${checked.identityLine} · ${lapseWords(null, tool, "key")}`} />;
  return (
    <CheckLine
      line={`${checked.identity?.kind === "unnamed" ? `Read with ${lowerFirst(checked.identityLine)}` : `Signed in as ${checked.identityLine}`} · ${lapseWords(checked.lapsesAt, tool)}`}
    />
  );
}

/** What tells a connection from another of the client's of the same name (AFK-11556): the server's words, or the day it was made, in the reader's zone. */
export function apartLine(c: { apart?: string | null; apartAt?: string | null }): string | null {
  return c.apart ?? (c.apartAt ? `connected ${format(new Date(c.apartAt), "d MMM yyyy")}` : null);
}

/** A connection's name on its row, with what tells it from another of the client's connections of the same name (AFK-11556). */
export function ConnectionName({ c }: { c: { name: string; apart?: string | null; apartAt?: string | null } }) {
  const apart = apartLine(c);
  return (
    <span className="min-w-0 break-words text-sm">
      {c.name}
      {apart ? <span className="text-muted-foreground"> · {apart}</span> : null}
    </span>
  );
}

/** One check's line: passed, with what it says, or refused, with why. */
export function CheckLine({ line, error }: { line?: string; error?: string | null }) {
  if (error) {
    return (
      <p className="flex items-start gap-1.5 text-xs text-destructive" role="alert">
        <X aria-hidden className="mt-0.5 size-3.5 shrink-0" />
        <span className="min-w-0 break-words">{error}</span>
      </p>
    );
  }
  if (!line) return null;
  return (
    <p className="flex items-start gap-1.5 text-xs text-muted-foreground" role="status">
      <Check aria-hidden className="mt-0.5 size-3.5 shrink-0 text-success" />
      <span className="min-w-0 wrap-anywhere">{line}</span>
    </p>
  );
}

const lowerFirst = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);
