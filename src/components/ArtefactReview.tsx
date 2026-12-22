"use client";

import { useState } from "react";
import { format } from "date-fns/format";
import { Send } from "lucide-react";
import { reread, useDetail } from "@/lib/client-data";
import { Button } from "./ui/button";
import { mayWrite } from "@/lib/write-gate";
import ArtefactReviewDialog, { reviewsOf, type ArtefactReviewView } from "./ArtefactReviewDialog";
import { publishOf } from "./ArtefactPublish";
import { useSight } from "./SightProvider";

const day = (at: string) => format(new Date(at), "d MMM yyyy");

/**
 * *Send for review…* on an artefact's page (AFK-14486, the design
 * 7e6981a1@3's `artefact-in-review.html`), beside *Print or save as PDF*,
 * for a person who steers at the artefact's product: below `lg` a 44px icon
 * named *Send for review*. It opens the review dialog.
 */
export function SendForReviewPress({ docId, productId }: { docId: string; productId: string }) {
  // Drawn where the send's need is met; the dialog's own sender makes the write.
  const may = mayWrite(useSight(), "POST", reviewsOf(docId), { kind: "product", id: productId });
  const { refresh } = useDetail<ArtefactReviewView>(reviewsOf(docId), { pollMs: null });
  const [open, setOpen] = useState(false);
  if (!may) return null;
  // A send makes a newer version the one Publish would publish, so the
  // publish read beside this press is read again too (AFK-14736).
  const sent = () => void Promise.all([refresh(), reread(publishOf(docId))]);
  return (
    <>
      <Button variant="outline" className="shrink-0 max-lg:size-11 max-lg:px-0 print:hidden" aria-label="Send for review" title="Send for review" onClick={() => setOpen(true)}>
        <Send aria-hidden data-icon="inline-start" />
        <span className="max-lg:hidden">Send for review…</span>
      </Button>
      {open && <ArtefactReviewDialog docId={docId} productId={productId} onClose={() => setOpen(false)} onSent={sent} />}
    </>
  );
}

/**
 * The Review row of an artefact's facts (AFK-14486): which version was sent
 * for review, when, and until when its link opens, with *Copy link*; a
 * print's version and day; and *Not sent for review yet.* before any send.
 */
export function ReviewFact({ docId }: { docId: string }) {
  const { data, failure } = useDetail<ArtefactReviewView>(reviewsOf(docId), { pollMs: null });
  if (data === null) return <span className="text-muted-foreground">{failure ? "Couldn't read the review." : "Loading…"}</span>;
  const review = data.review;
  if (!review) return <>Not sent for review yet.</>;
  if (review.how === "print") return <>Version {review.version}, printed for review on {day(review.at)}.</>;
  return <SentLine version={review.version} at={review.at} share={review.share} />;
}

/** A version sent on a link: when, and until when the link opens with Copy link, or that it has closed. */
function SentLine({ version, at, share }: { version: number; at: string; share: ArtefactReviewView["shares"][number] }) {
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const open = !share.revokedAt && Date.parse(share.expiresAt) > Date.now();
  async function copy(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      setError("Couldn't reach the clipboard: open Send for review… and copy it there.");
    }
  }
  if (!open) return <>Version {version}, sent on {day(at)}. The link has closed.</>;
  return (
    <>
      Version {version}, sent on {day(at)}. The link is open until {day(share.expiresAt)}.
      {share.url && (
        <>
          {" "}
          <Button variant="link" size="xs" className="px-0 align-baseline lg:h-auto" onClick={() => void copy(share.url!)}>
            {copied ? "Copied" : "Copy link"}
          </Button>
        </>
      )}
      {error && (
        <span role="alert" className="block text-destructive">
          {error}
        </span>
      )}
    </>
  );
}
