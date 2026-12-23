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
import { frameSend, type SendHeader } from "@/lib/review-send";
import type { ReviewHow } from "@/lib/domain/artefact-reviews";
import Loading from "./Loading";
import { useWrite } from "./useWrite";
import PressRefusal from "./PressRefusal";
import { fencePngs } from "./diagram-png";
import { askedWhileChecking, CHECKING, useClosed } from "./asked-while-checking";
import { sentence } from "./artefact-words";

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

type Stage = "drawing" | "checking" | "sending";
const STAGE_WORDS: Record<Stage, string> = { drawing: "Drawing the diagrams…", checking: CHECKING, sending: "Sending…" };

/** Whether the dialog can send: a sender for the person, and a version to send. */
const ready = (post: unknown, version: number | null): boolean => !!post && version !== null;

/** What the dialog says it sends: the newest version, by its number once the read lands, so the title never moves (AFK-14973). */
const whatItSends = (version: number | null) =>
  `Anyone with the link reads ${version === null ? "the newest version" : `version ${version}, the newest,`} on white paper, with the diagrams, and nothing of afk: no source, no ref and no person’s name. It opens only where afk’s design links reach, such as your tailnet, so send a PDF to anyone else.`;

/** Why both presses are held once the read has landed: the artefact has no version to send. */
const HELD = "This artefact has no version to send yet. The session writing it writes one.";

/** A diagram that won't draw at the press, as Publish words it (AFK-14973). */
const UNDRAWN = (n: number) => `Diagram ${n} wouldn't draw in this browser, so nothing was sent. Check the diagram's mermaid in the artefact.`;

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
  // A refusal beside the press it answers: Create link's and the made link's Copy, Print for review's, and a live link's row (AFK-14973).
  const [linkError, setLinkError] = useState<string | null>(null);
  const [printError, setPrintError] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ id: string; line: string } | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const version = data?.version ?? null;
  const closed = useClosed();

  /** The newest version and its diagrams, sent as one frame; asked again while gitleaks reads it, reading Checking for secrets… from afk's first answer that it is. */
  async function send(how: ReviewHow, setError: (line: string) => void): Promise<ReviewShareRow | null> {
    if (!post || version === null) return null;
    if (!data) return null;
    try {
      setBusy({ how, stage: data.fences.length > 0 ? "drawing" : "sending" });
      const pngs = await fencePngs(data.fences, UNDRAWN);
      const header: SendHeader = { version, how, days: Number(days), diagrams: data.fences.map((f, i) => ({ hash: f.hash, bytes: pngs[i].length })) };
      const body = frameSend(header, pngs);
      setBusy({ how, stage: "sending" });
      const answer = await askedWhileChecking(() => post<SendAnswer>({ body }), {
        until: Date.now() + CHECK_WAIT_MS,
        stale: "afk was still checking the version for secrets after three minutes. Send it again.",
        onChecking: () => setBusy({ how, stage: "checking" }),
        closed,
      });
      return answer.review?.share ?? null;
    } catch (e) {
      setError(sentence(e instanceof Error ? e.message : String(e)));
      return null;
    }
  }

  async function make() {
    setLinkError(null);
    try {
      const share = await send("link", setLinkError);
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
    setPrintError(null);
    const tab = window.open("about:blank", "_blank");
    try {
      const share = await send("print", setPrintError);
      if (share) onSent();
      const why = printIn(tab, share);
      if (why) setPrintError(sentence(why));
    } finally {
      setBusy(null);
    }
  }

  /** The link copied, or why not beside the press that asked: the made link's, or a live link's row. */
  async function copy(url: string, row?: string) {
    setLinkError(null);
    setRowError(null);
    try {
      await navigator.clipboard.writeText(url);
      setCopied(url);
    } catch {
      if (row) setRowError({ id: row, line: "Couldn't reach the clipboard, so the link wasn't copied." });
      else setLinkError("Couldn't reach the clipboard: select the link and copy it.");
    }
  }

  async function revoke(id: string) {
    if (!revokeShare) return;
    setRevoking(id);
    setRowError(null);
    try {
      const res = await revokeShare<{ error?: string }>({ url: `${endpoint}/${encodeURIComponent(id)}` });
      if (!res.ok) setRowError({ id, line: sentence(res.line) });
      if (made?.id === id) setMade(null);
      onSent();
      await refresh();
    } finally {
      setRevoking(null);
    }
  }

  const locked = busy !== null || !ready(post, version);
  // The title stays from first draw; the version reads in the description once the read lands (AFK-14973).
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Send for review</DialogTitle>
          <DialogDescription className="text-xs">{whatItSends(version)}</DialogDescription>
        </DialogHeader>
        <LinkMaker made={made} copied={copied} days={days} onDays={setDays} label={pressWords(busy, "link", "Create link")} locked={locked} onMake={() => void make()} onCopy={(url) => void copy(url)} />
        {data && version === null && <p className="text-xs text-muted-foreground">{HELD}</p>}
        <PressRefusal line={linkError} />
        <LiveLinks
          data={data}
          failure={failure}
          copied={copied}
          revoking={revoking}
          rowError={rowError}
          onCopy={(url, id) => void copy(url, id)}
          onRevoke={revokeShare ? (id) => void revoke(id) : null}
        />
        <PressRefusal line={printError} />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Done
          </Button>
          <Button variant="outline" onClick={() => void print()} disabled={locked} focusableWhenDisabled>
            {pressWords(busy, "print", "Print for review")}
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
  rowError,
  onCopy,
  onRevoke,
}: {
  data: ArtefactReviewView | null;
  failure: string | null;
  copied: string | null;
  revoking: string | null;
  /** A row's Copy or Revoke refused, drawn under that row. */
  rowError: { id: string; line: string } | null;
  onCopy: (url: string, id: string) => void;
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
            <li key={s.id} className="py-1.5 text-sm">
              <div className="flex items-center gap-2">
                {s.createdBy && <PersonAvatar name={s.createdBy.name} id={s.createdBy.id} size="xs" />}
                <span className="mr-auto">
                  Version {s.version} · until {momentDayWords(s.expiresAt)}
                  {s.createdBy && <span className="text-muted-foreground"> · made by {s.createdBy.name}</span>}
                </span>
                {s.url && (
                  <Button variant="ghost" size="sm" onClick={() => onCopy(s.url!, s.id)}>
                    {copied === s.url ? "Copied" : "Copy"}
                  </Button>
                )}
                {onRevoke && (
                  <Button variant="ghost" size="sm" className="text-destructive" disabled={revoking === s.id} focusableWhenDisabled onClick={() => onRevoke(s.id)}>
                    {revoking === s.id ? "Revoking…" : "Revoke"}
                  </Button>
                )}
              </div>
              {rowError?.id === s.id && <PressRefusal line={rowError.line} />}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
