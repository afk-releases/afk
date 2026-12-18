"use client";

import { useState } from "react";
import { useDetail } from "@/lib/client-data";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { PersonAvatar } from "@/components/PersonAvatar";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { momentDayWords } from "@/lib/moment-words";
import { frameSend, MAX_DIAGRAM_BYTES, type SendHeader } from "@/lib/review-send";
import type { ReviewHow } from "@/lib/domain/artefact-reviews";
import Loading from "./Loading";
import { useWrite, type Sent } from "./useWrite";
import PressRefusal from "./PressRefusal";
import { diagramPng } from "./diagram-png";

/** A review link as the dialog and the Review row show it. */
export interface ReviewShareRow {
  id: string;
  version: number;
  purpose: ReviewHow;
  url: string | null;
  expiresAt: string;
  revokedAt: string | null;
  createdAt: string;
  createdBy: { id: string; name: string } | null;
}

/** An artefact's review, as `GET /api/docs/[id]/reviews` answers. */
export interface ArtefactReviewView {
  version: number | null;
  fences: { hash: string; source: string; alt: string }[];
  shares: ReviewShareRow[];
  review: { version: number; how: ReviewHow; at: string; share: ReviewShareRow } | null;
}

const LASTS: Record<string, string> = { "1": "1 day", "7": "7 days", "30": "30 days", "90": "90 days" };

/** How long the dialog asks again while gitleaks reads the version: past the scan's own bound, which then refuses in words. */
const CHECK_WAIT_MS = 3 * 60_000;
const ASK_AGAIN_MS = 3_000;

type Stage = "drawing" | "checking" | "sending";
const STAGE_WORDS: Record<Stage, string> = { drawing: "Drawing the diagrams…", checking: "Checking for secrets…", sending: "Sending…" };

/** Whether the dialog can send: a sender for the person, and a version to send. */
const ready = (post: unknown, version: number | null): boolean => !!post && version !== null;

const titleOf = (version: number | null) => (version === null ? "Send for review" : `Send version ${version} for review`);

/** A press's words: what the send under way is doing, where it is this press's, else its name. */
const pressWords = (busy: { how: ReviewHow; stage: Stage } | null, how: ReviewHow, idle: string) => (busy?.how === how ? STAGE_WORDS[busy.stage] : idle);

/**
 * The page a print's link opens, set to print, in the tab opened at the
 * press, or why nothing printed: the send refused (its words are said
 * already), no page named, or a blocked tab.
 */
function printIn(tab: Window | null, share: ReviewShareRow | null): string | null {
  if (!share?.url) {
    tab?.close();
    return share ? "afk sent it for review, but couldn't say where the page is." : null;
  }
  if (!tab) return "Your browser blocked the new tab, so nothing was printed. Allow pop-ups for afk and press Print for review again.";
  tab.opener = null;
  tab.location.href = `${share.url}?print`;
  return null;
}

/** Create link with how long it lasts, or the link it made with Copy. */
function LinkMaker({
  made,
  copied,
  days,
  onDays,
  label,
  locked,
  onMake,
  onCopy,
}: {
  made: ReviewShareRow | null;
  copied: string | null;
  days: string;
  onDays: (days: string) => void;
  label: string;
  locked: boolean;
  onMake: () => void;
  onCopy: (url: string) => void;
}) {
  if (made?.url) {
    const url = made.url;
    return (
      <div className="flex flex-col gap-1">
        <Label htmlFor="review-link" className="text-xs text-muted-foreground">
          Link, until {momentDayWords(made.expiresAt)}
        </Label>
        <div className="flex gap-2">
          <Input id="review-link" readOnly value={url} onFocus={(e) => e.currentTarget.select()} />
          <Button onClick={() => onCopy(url)}>{copied === url ? "Copied" : "Copy"}</Button>
        </div>
      </div>
    );
  }
  return (
    <div className="flex items-end gap-2">
      <div className="flex flex-col gap-1">
        <Label className="text-xs text-muted-foreground">Lasts</Label>
        <Select items={LASTS} value={days} onValueChange={(v) => onDays(v as string)}>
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
      <Button onClick={onMake} disabled={locked} focusableWhenDisabled>
        {label}
      </Button>
    </div>
  );
}

/** What a send answers: its review once sent, or that gitleaks is still reading it. */
type SendAnswer = { review?: { share: ReviewShareRow }; checking?: boolean; error?: string };

/** Each fence drawn in the print colours, in order; a fence that won't draw is refused in words naming it. */
async function drawn(fences: ArtefactReviewView["fences"]): Promise<Uint8Array[]> {
  const pngs: Uint8Array[] = [];
  for (const [i, f] of fences.entries()) {
    const png = await diagramPng(f.source, f.hash.slice(0, 12), MAX_DIAGRAM_BYTES).catch((e: unknown) => {
      throw new Error(`Couldn't draw diagram ${i + 1} (${f.alt}): ${e instanceof Error ? e.message : String(e)}`);
    });
    pngs.push(png);
  }
  return pngs;
}

/** The send posted, and posted again every few seconds while afk answers that gitleaks is still reading it, up to its wait. */
async function sentUntilChecked(postOnce: () => Promise<Sent<SendAnswer>>, stage: (s: Stage) => void): Promise<ReviewShareRow> {
  const until = Date.now() + CHECK_WAIT_MS;
  for (;;) {
    stage("sending");
    const res = await postOnce();
    if (!res.ok) throw new Error(res.line);
    if (res.data.review) return res.data.review.share;
    if (Date.now() >= until) throw new Error("afk was still checking the version for secrets after three minutes. Send it again.");
    stage("checking");
    await new Promise((done) => setTimeout(done, ASK_AGAIN_MS));
  }
}

/** The endpoint of an artefact's review. */
export const reviewsOf = (docId: string) => `/api/docs/${encodeURIComponent(docId)}/reviews`;

/**
 * Send for review… on an artefact's page (AFK-14486), a copy of
 * `DesignShareDialog`: a link to the newest version for reviewers who reach
 * afk's design origin, lasting 30 days unless you choose otherwise, at most
 * 90, and the artefact's live links, each revocable at once. *Print for
 * review* prints the same page that link opens, for reviewers sent a PDF.
 * Each send draws the version's diagrams in the print colours and sends
 * them with it. Only a person sends: no tool reaches it.
 */
export default function ArtefactReviewDialog({ docId, productId, onClose, onSent }: { docId: string; productId: string; onClose: () => void; onSent: () => void }) {
  const endpoint = `/api/docs/${encodeURIComponent(docId)}/reviews`;
  const { data, failure, refresh } = useDetail<ArtefactReviewView>(endpoint, { pollMs: null });
  const post = useWrite("POST", endpoint, productId);
  const revokeShare = useWrite("DELETE", `${endpoint}/share`, productId);
  const [days, setDays] = useState("30");
  const [made, setMade] = useState<ReviewShareRow | null>(null);
  // Which press is out, and how far it has got: each locks both presses until afk answers (AFK-10591).
  const [busy, setBusy] = useState<{ how: ReviewHow; stage: Stage } | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const version = data?.version ?? null;

  /** The newest version and its diagrams, sent as one frame; asked again while gitleaks reads it. */
  async function send(how: ReviewHow): Promise<ReviewShareRow | null> {
    if (!post || version === null) return null;
    if (!data) return null;
    try {
      setBusy({ how, stage: "drawing" });
      const pngs = await drawn(data.fences);
      const header: SendHeader = { version, how, days: Number(days), diagrams: data.fences.map((f, i) => ({ hash: f.hash, bytes: pngs[i].length })) };
      const body = frameSend(header, pngs);
      return await sentUntilChecked(() => post<SendAnswer>({ body }), (stage) => setBusy({ how, stage }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return null;
    }
  }

  async function make() {
    setError(null);
    try {
      const share = await send("link");
      if (!share) return;
      setMade(share);
      onSent();
      await refresh();
    } finally {
      setBusy(null);
    }
  }

  /** Print for review: the page the link opens, in a tab opened at the press so no pop-up blocker stops it, printing itself once loaded. */
  async function print() {
    setError(null);
    const tab = window.open("about:blank", "_blank");
    try {
      const share = await send("print");
      if (share) onSent();
      const why = printIn(tab, share);
      if (why) setError(why);
    } finally {
      setBusy(null);
    }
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
      onSent();
      await refresh();
    } finally {
      setRevoking(null);
    }
  }

  const locked = busy !== null || !ready(post, version);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{titleOf(version)}</DialogTitle>
          <DialogDescription className="text-xs">
            Anyone with the link reads this version on white paper, with the diagrams, and nothing of afk: no source, no ref and no person&apos;s name. It opens only where afk&apos;s design links reach, such as your tailnet, so send a PDF to anyone else.
          </DialogDescription>
        </DialogHeader>
        <LinkMaker made={made} copied={copied} days={days} onDays={setDays} label={pressWords(busy, "link", "Create link")} locked={locked} onMake={() => void make()} onCopy={(url) => void copy(url)} />
        <PressRefusal line={error} />
        <LiveLinks
          data={data}
          failure={failure}
          copied={copied}
          revoking={revoking}
          onCopy={(url) => void copy(url)}
          onRevoke={revokeShare ? (id) => void revoke(id) : null}
        />
        <DialogFooter>
          <Button variant="outline" onClick={() => void print()} disabled={locked} focusableWhenDisabled>
            {pressWords(busy, "print", "Print for review")}
          </Button>
          <Button variant="outline" onClick={onClose}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The artefact's live links, each with Copy, and Revoke for whoever may revoke. Loading… until the read answers, never None. before it (AFK-8506). */
function LiveLinks({
  data,
  failure,
  copied,
  revoking,
  onCopy,
  onRevoke,
}: {
  data: ArtefactReviewView | null;
  failure: string | null;
  copied: string | null;
  revoking: string | null;
  onCopy: (url: string) => void;
  onRevoke: ((id: string) => void) | null;
}) {
  return (
    <div className="flex flex-col gap-1">
      <h2 className="text-xs font-medium text-muted-foreground">Live links</h2>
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
                Version {s.version} · until {momentDayWords(s.expiresAt)}
                {s.createdBy && <span className="text-muted-foreground"> · made by {s.createdBy.name}</span>}
              </span>
              {s.url && (
                <Button variant="ghost" size="sm" onClick={() => onCopy(s.url!)}>
                  {copied === s.url ? "Copied" : "Copy"}
                </Button>
              )}
              {onRevoke && (
                <Button variant="ghost" size="sm" className="text-destructive" disabled={revoking === s.id} focusableWhenDisabled onClick={() => onRevoke(s.id)}>
                  {revoking === s.id ? "Revoking…" : "Revoke"}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
