"use client";

import { useState } from "react";
import type { RoleScope } from "@/lib/domain/jobs";
import { failureWords, useDetail } from "@/lib/client-data";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { PersonAvatar } from "@/components/PersonAvatar";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { momentDayWords } from "@/lib/moment-words";
import Loading from "./Loading";
import { useWrite } from "./useWrite";
import PressRefusal from "./PressRefusal";

export interface ShareRow {
  id: string;
  version: number;
  url: string | null;
  expiresAt: string;
  createdAt: string;
  /** Who made it (AFK-1036); null on a link made before afk recorded it. */
  createdBy: { id: string; name: string } | null;
}

const LASTS: Record<string, string> = { "1": "1 day", "7": "7 days", "30": "30 days", "90": "90 days" };

function day(iso: string): string {
  return momentDayWords(iso);
}

/**
 * Share… on the design page (AFK-845): a read-only link to the version on
 * screen that someone without afk can open, lasting 30 days unless you
 * choose otherwise, and the design's live links, each revocable at once.
 * Only a person shares: no tool makes one.
 */
export default function DesignShareDialog({
  designId,
  scope,
  version,
  onClose,
}: {
  designId: string;
  /** The design's owner, whose Members share it. */
  scope: RoleScope;
  version: number;
  onClose: () => void;
}) {
  const endpoint = `/api/designs/${encodeURIComponent(designId)}/shares`;
  // Read once: a failed first read says so, and how to read again (AFK-8506).
  const { data, failure, refresh } = useDetail<{ shares: ShareRow[] }>(endpoint, { pollMs: null });
  const share = useWrite("POST", endpoint, scope);
  // Each share's own route, its id given at the press.
  const revokeShare = useWrite("DELETE", `${endpoint}/share`, scope);
  const [days, setDays] = useState("30");
  const [made, setMade] = useState<ShareRow | null>(null);
  // Set while the new link's write is out: Create link reads Creating… and locks until afk answers (AFK-10591).
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  // A press's failure, Create link's, a revoke's or Copy's, reads inside the dialog as role="alert" (AFK-11246).
  const [error, setError] = useState<string | null>(null);
  // The share whose revoke is out (AFK-4644): its button reads Revoking… and locks until afk answers.
  const [revoking, setRevoking] = useState<string | null>(null);

  async function make() {
    if (!share) return;
    setBusy(true);
    setError(null);
    const res = await share<{ share?: ShareRow; error?: string }>({ body: { version, days: Number(days) } });
    setBusy(false);
    if (!res.ok || !res.data.share) {
      setError(res.line ?? failureWords(res.status, "", ""));
      return;
    }
    setMade(res.data.share);
    await refresh();
  }

  async function copy(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(url);
    } catch {
      setError("Couldn't reach the clipboard: select the link and copy it.");
    }
  }

  async function revoke(id: string) {
    if (!revokeShare) return;
    setRevoking(id);
    setError(null);
    try {
      const res = await revokeShare<{ error?: string }>({ url: `${endpoint}/${encodeURIComponent(id)}` });
      if (!res.ok) setError(res.line);
      if (made?.id === id) setMade(null);
      await refresh();
    } finally {
      setRevoking(null);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Share version {version}</DialogTitle>
          <DialogDescription className="text-xs">
            Anyone with the link sees this version&apos;s boards and notes, read-only, without afk&apos;s pages or any session&apos;s name. Until the hub&apos;s front door routes designs, it opens only on your tailnet.
          </DialogDescription>
        </DialogHeader>
        {made?.url ? (
          <div className="flex flex-col gap-1">
            <Label htmlFor="share-link" className="text-xs text-muted-foreground">
              Link, until {day(made.expiresAt)}
            </Label>
            <div className="flex gap-2">
              <Input id="share-link" readOnly value={made.url} onFocus={(e) => e.currentTarget.select()} />
              <Button onClick={() => void copy(made.url!)}>{copied === made.url ? "Copied" : "Copy"}</Button>
            </div>
          </div>
        ) : (
          <div className="flex items-end gap-2">
            <div className="flex flex-col gap-1">
              <Label className="text-xs text-muted-foreground">Lasts</Label>
              <Select items={LASTS} value={days} onValueChange={(v) => setDays(v as string)}>
                <SelectTrigger className="w-32" aria-label="Lasts">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(LASTS).map(([v, label]) => (
                    <SelectItem key={v} value={v}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <Button onClick={() => void make()} disabled={busy || !share} focusableWhenDisabled>
              {busy ? "Creating…" : "Create link"}
            </Button>
          </div>
        )}
        <PressRefusal line={error} />
        <div className="flex flex-col gap-1">
          <h2 className="text-xs font-medium text-muted-foreground">Live links</h2>
          {/* Loading… until the shares read answers, never None. before it (AFK-8506). */}
          {data === null ? (
            <Loading failure={failure} name="Live links" then="Close this and open it again to read them." />
          ) : data.shares.length === 0 ? (
            <p className="text-sm text-muted-foreground">None.</p>
          ) : (
            <ul className="flex flex-col divide-y divide-border">
              {data.shares.map((s) => (
                <li key={s.id} className="flex items-center gap-2 py-1.5 text-sm">
                  {s.createdBy && <PersonAvatar name={s.createdBy.name} id={s.createdBy.id} size="xs" />}
                  <span className="mr-auto">
                    Version {s.version} · until {day(s.expiresAt)}
                    {s.createdBy && <span className="text-muted-foreground"> · made by {s.createdBy.name}</span>}
                  </span>
                  {s.url && (
                    <Button variant="ghost" size="sm" onClick={() => void copy(s.url!)}>
                      {copied === s.url ? "Copied" : "Copy"}
                    </Button>
                  )}
                  {revokeShare && (
                    <Button variant="ghost" size="sm" className="text-destructive" disabled={revoking === s.id} focusableWhenDisabled onClick={() => void revoke(s.id)}>
                      {revoking === s.id ? "Revoking…" : "Revoke"}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
