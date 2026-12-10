"use client";

import { useState, type ReactNode } from "react";
import { format } from "date-fns/format";
import { Scale, Undo2 } from "lucide-react";
import type { AmendmentDetail, LeanInboxItem } from "@/lib/domain/activity";
import { isNoticeDocument, NOTICE_WORDS } from "@/lib/domain/amendments";
import { fromLine } from "@/lib/inbox-format";
import { useDetail } from "@/lib/client-data";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import Loading from "./Loading";
import Markdown from "./Markdown";
import RefChip from "./RefChip";
import RefText from "./RefText";
import { TextDiff } from "./TextDiff";
import { useWrite } from "./useWrite";
import { useYou } from "./you-context";

/** A notice's words, by the document it wrote: the Security standard's or the Ops policy's (AFK-13648). */
function wordsOf(a: Pick<AmendmentDetail, "document"> | null) {
  return NOTICE_WORDS[a && isNoticeDocument(a.document) ? a.document : "security_lead"];
}

/**
 * A notice's pane (AFK-7227, boards 2 to 5 of design 2a3b018a): a Security
 * standard or Ops policy (AFK-13648) change afk's judge found only narrows,
 * written at once. The diff whole, the line saying afk's judge found it
 * only narrows, its keeper's why, and one press, *Undo…*, which opens in place as Decline… does:
 * a reason, then *Undo the change* and *Cancel*. Undone, the pane ends on
 * the settled line. The Inbox marks it read as it opens (`useMarkOpened`).
 */
export function NoticePane({ item, onActed, back }: { item: LeanInboxItem; onActed: () => void; back?: ReactNode }) {
  const product = item.product!;
  const id = item.notice!.id;
  const url = `/api/products/${encodeURIComponent(product.id)}/amendments/${encodeURIComponent(id)}`;
  const { data, failure, refresh } = useDetail<AmendmentDetail>(url);
  const a = data?.id === id ? data : null;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {back && (
        <div className="flex shrink-0 items-center gap-2 border-b border-border px-4">
          {back}
          <span className="min-w-0 shrink-[5] truncate text-[13px] font-semibold">{fromLine(item)}</span>
        </div>
      )}
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3">
        <p className="px-1 text-xs text-muted-foreground">{product.name}</p>
        <article className="flex flex-col gap-3 rounded-lg border border-border bg-card px-4 pt-3 pb-4">
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-2">
              <Scale aria-hidden className="size-3.5 text-info" />
              {item.ref && <RefChip refId={item.ref} icon={false} />}
              <span className="rounded-full bg-muted px-2 py-0.5 text-2xs font-medium text-muted-foreground">Notice · {item.subject}</span>
            </div>
            <h2 className="text-[15px] font-medium leading-snug"><RefText text={item.title} /></h2>
            {a?.notice && <Byline at={a.notice.at} undone={a.notice.undone} keeper={wordsOf(a).keeper} />}
          </div>
          {!a?.notice ? (
            <Loading failure={failure} className="border-t border-border pt-3 text-sm text-muted-foreground" />
          ) : (
            <NoticeBody productId={product.id} productName={product.name} url={url} a={a} onActed={() => { void refresh(); onActed(); }} />
          )}
        </article>
      </div>
    </div>
  );
}

/** "written by the Security lead · 12 min ago", and once undone "· undone by you · 15:04". */
function Byline({ at, undone, keeper }: { at: string; undone?: NonNullable<AmendmentDetail["notice"]>["undone"]; keeper: string }) {
  const you = useYou();
  const by = undone ? (undone.by && undone.by.id !== you?.id ? undone.by.name : "you") : null;
  const when = undone ? format(new Date(at), "HH:mm") : ago(at);
  return (
    <p className="text-2xs text-muted-foreground">
      written by {keeper} · {when}
      {undone && ` · undone by ${by} · ${format(new Date(undone.at), "HH:mm")}`}
    </p>
  );
}

function ago(iso: string): string {
  const mins = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  return format(new Date(iso), "d MMM, HH:mm");
}

/** The change, the judge's line, the why, then Undo… or how it was undone. */
function NoticeBody({ productId, productName, url, a, onActed }: { productId: string; productName: string; url: string; a: AmendmentDetail; onActed: () => void }) {
  const notice = a.notice!;
  const words = wordsOf(a);
  const you = useYou();
  return (
    <>
      <div className="flex flex-col gap-2 border-t border-border pt-3">
        <h3 className="text-2xs uppercase tracking-wide text-muted-foreground">The change</h3>
        <TextDiff oldString={a.oldString} newString={a.newString} />
        <p className="text-xs leading-normal text-muted-foreground">
          Written into the {words.document} at {format(new Date(notice.at), "HH:mm")}. afk&apos;s judge found that it only narrows what the {words.noun} allows.
        </p>
      </div>
      {a.why.trim() && (
        <div className="text-sm">
          <Markdown>{a.why}</Markdown>
        </div>
      )}
      {notice.undo === "undone" && notice.undone ? (
        <p className="border-t border-border pt-3 text-sm text-muted-foreground">
          {notice.undone.by && notice.undone.by.id !== you?.id ? `${notice.undone.by.name} undid` : "You undid"} it at {format(new Date(notice.undone.at), "HH:mm")}. The {words.document} reads as it
          did before, and {words.keeper} has {notice.undone.by && notice.undone.by.id !== you?.id ? "their" : "your"} reason.
        </p>
      ) : notice.undo === "available" ? (
        you && notice.approvers.some((p) => p.id === you.id) ? (
          <UndoPress productId={productId} productName={productName} url={url} lines={lineCount(a.oldString)} words={words} onActed={onActed} />
        ) : (
          <p className="text-xs text-muted-foreground">Only a Policy approver of {productName} can undo it.</p>
        )
      ) : null}
    </>
  );
}

function lineCount(text: string): number {
  return text === "" ? 0 : text.replace(/\n$/, "").split("\n").length;
}

const COUNT = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

/**
 * *Undo…*, opening in place as Decline… does (board 3): a reason, a line
 * saying what Undo writes, then *Undo the change* and *Cancel*. Drawn only
 * for a Policy approver of its product (AFK-7550), and only where the route
 * manifest lets them undo it: an Admin of its product.
 */
function UndoPress({ productId, productName, url, lines, words, onActed }: { productId: string; productName: string; url: string; lines: number; words: ReturnType<typeof wordsOf>; onActed: () => void }) {
  const send = useWrite("POST", url, productId);
  const [asking, setAsking] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  if (!send) return <p className="text-xs text-muted-foreground">An Admin of {productName} can undo it.</p>;
  if (!asking) {
    return (
      <div className="flex">
        <Button variant="outline" onClick={() => setAsking(true)} className="max-sm:min-h-11 max-sm:flex-1">
          <Undo2 aria-hidden />
          Undo…
        </Button>
      </div>
    );
  }
  const what = lines === 0 ? `Undo takes the added lines back out of the ${words.document}` : `Undo writes the ${lines <= 10 ? COUNT[lines] : lines} line${lines === 1 ? "" : "s"} back into the ${words.document}`;
  async function undo() {
    if (!send) return;
    setBusy(true);
    setSaid(null);
    const res = await send<{ error?: string }>({ body: { outcome: "undone", note } }).finally(() => setBusy(false));
    if (!res.ok) {
      setSaid(res.data.error ?? "afk couldn't undo it just now: try again.");
      return;
    }
    onActed();
  }
  return (
    <div className="flex flex-col gap-2">
      <label htmlFor="notice-undo-why" className="text-xs text-muted-foreground">
        Why undo it? {words.Keeper} hears your reason.
      </label>
      <Textarea id="notice-undo-why" autoFocus value={note} onChange={(e) => setNote(e.target.value)} />
      <p className="text-xs text-muted-foreground">{what}, and {words.again}.</p>
      <div className="flex gap-2">
        <Button variant="destructive" onClick={() => void undo()} disabled={busy || !note.trim()} className="max-sm:min-h-11 max-sm:flex-1">
          <Undo2 aria-hidden />
          {busy ? "Undoing…" : "Undo the change"}
        </Button>
        <Button variant="ghost" onClick={() => setAsking(false)} disabled={busy} className="max-sm:min-h-11">
          Cancel
        </Button>
      </div>
      {said && <p role="alert" className="text-xs text-destructive">{said}</p>}
    </div>
  );
}
