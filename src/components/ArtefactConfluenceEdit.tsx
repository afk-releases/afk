"use client";

import { useState } from "react";
import { useDetail } from "@/lib/client-data";
import { mayWrite } from "@/lib/write-gate";
import { momentDayWords } from "@/lib/moment-words";
import type { DiffPart } from "@/lib/domain/documents";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";
import { useSight } from "./SightProvider";
import { useWrite, type Sent } from "./useWrite";
import { EditDiff } from "./EditDiff";
import PressRefusal from "./PressRefusal";
import { publishOf, type ArtefactPublishView } from "./ArtefactPublish";
import { askedWhileChecking, CHECKING, useClosed } from "./asked-while-checking";
import { sentence, whoseEdit } from "./artefact-words";

/** An edit made in Confluence as the artefact's Confluence row reads it (AFK-14492). */
export type ConfluenceEditView = NonNullable<ArtefactPublishView["edit"]>;

/** The edit with the person's change, as `GET /api/docs/[id]/confluence-edit` answers. */
interface EditDiffView {
  edit: (ConfluenceEditView & { base: number | null; parts: DiffPart[] | null; cut: boolean }) | null;
}

/** The endpoint of an artefact's edit made in Confluence. */
export const confluenceEditOf = (docId: string) => `/api/docs/${encodeURIComponent(docId)}/confluence-edit`;

/** How long a take asks again while gitleaks reads the version it would write. */
const WAIT_MS = 3 * 60_000;

/** What a decision answers: the edit decided, that afk is still checking, or why not. */
type DecideAnswer = { edit?: unknown; checking?: boolean };

/** The press, asked again while afk answers that gitleaks is still reading the version a take would write, reading Checking for secrets… from its first such answer, and asking nothing more once `closed`. Throws its refusal. */
async function decided(press: () => Promise<Sent<DecideAnswer>>, stage: (s: string) => void, closed?: () => boolean): Promise<void> {
  await askedWhileChecking(press, {
    until: Date.now() + WAIT_MS,
    stale: "afk was still checking the merged version for secrets after three minutes. Press Take it in again.",
    onChecking: () => stage(CHECKING),
    closed,
  });
}

/** *Take it in* and *Turn it down*, for a person who steers on the product: the press, its stage and its refusal; `closed` where they sit in a dialog. */
function useDecide(docId: string, productId: string, { pageVersion, onDone, closed }: { pageVersion: number; onDone: () => Promise<unknown>; closed?: () => boolean }) {
  const may = mayWrite(useSight(), "POST", confluenceEditOf(docId), { kind: "product", id: productId });
  const post = useWrite("POST", `/api/docs/${encodeURIComponent(docId)}/confluence-edit`, productId);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function decide(decision: "take" | "turn_down") {
    if (!post) return;
    setError(null);
    setBusy(decision === "take" ? "Taking it in…" : "Turning it down…");
    try {
      await decided(() => post<DecideAnswer>({ body: { pageVersion, decision } }), setBusy, closed);
      await onDone();
    } catch (e) {
      setError(sentence(e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(null);
    }
  }
  return { may: may && !!post, busy, error, decide };
}

/**
 * The Confluence edit row of an artefact's facts (AFK-14492): whose edit
 * and when, under the refusal it caused. Undecided, *Show the edit* opens
 * the person's change, and a person who steers on the product has *Take it
 * in* and *Turn it down*; decided, who decided it and how, and that the
 * next Publish writes over the page.
 */
export function ConfluenceEditFact({ docId, productId, edit }: { docId: string; productId: string; edit: ConfluenceEditView }) {
  if (edit.decision) return <DecidedLine edit={edit} decision={edit.decision} />;
  return <UndecidedLine docId={docId} productId={productId} edit={edit} />;
}

/** A decided edit: who decided it, how and when. */
function DecidedLine({ edit, decision: d }: { edit: ConfluenceEditView; decision: NonNullable<ConfluenceEditView["decision"]> }) {
  const how = d.kind === "taken" ? `taken in as version ${d.version}` : "turned down";
  return (
    <>
      {whoseEdit(edit)}, {how} by {d.by} on {momentDayWords(d.at)}. The next Publish writes over the page.
    </>
  );
}

/** What a decision's press reads: its own stage while it runs, else its name. */
function pressWords(busy: string | null, decision: "take" | "turn_down"): string {
  const turning = busy === "Turning it down…";
  if (decision === "turn_down") return turning ? busy! : "Turn it down";
  return busy !== null && !turning ? busy : "Take it in";
}

const LINK = "px-0 align-baseline lg:h-auto";

/** An undecided edit: whose and when, with Show the edit where afk read it back, and the decision's presses for a person who steers. */
function UndecidedLine({ docId, productId, edit }: { docId: string; productId: string; edit: ConfluenceEditView }) {
  const { refresh } = useDetail<ArtefactPublishView>(publishOf(docId), { pollMs: null });
  const [open, setOpen] = useState(false);
  const { may, busy, error, decide } = useDecide(docId, productId, { pageVersion: edit.pageVersion, onDone: refresh });
  const press = (key: "take" | "turn_down") => (
    <Button key={key} variant="link" size="xs" className={LINK} disabled={busy !== null} focusableWhenDisabled onClick={() => void decide(key)}>
      {pressWords(busy, key)}
    </Button>
  );
  const show = (
    <Button key="show" variant="link" size="xs" className={LINK} onClick={() => setOpen(true)}>
      Show the edit
    </Button>
  );
  const presses = [...(edit.read ? [show] : []), ...(may && edit.read ? [press("take")] : []), ...(may ? [press("turn_down")] : [])];
  return (
    <>
      {whoseEdit(edit)}, {edit.read ? "read back from Confluence." : "which afk couldn't read back from Confluence."}
      {presses.map((p, i) => (
        <span key={i}>{i === 0 ? " " : " · "}{p}</span>
      ))}
      <PressRefusal as="span" className="block" line={error} />
      {open && <EditDialog docId={docId} productId={productId} edit={edit} onClose={() => setOpen(false)} onDone={() => refresh().then(() => setOpen(false))} />}
    </>
  );
}

/** What the dialog says it shows, naming the version the edit is set beside once the read lands; the first sentence alone for a reader who can't decide. */
function editDescription(base: number | null, decides: boolean): string {
  const shown = `The page as afk read it back, set beside ${base === null ? "the version afk published" : `version ${base} as afk published it`}.`;
  return decides ? `${shown} Take it in to write the next version with it; turn it down to keep afk’s text, and the next Publish writes over it.` : shown;
}

/** Why a reader sees no presses: only a person who steers on the product decides. */
const CANT_DECIDE = "Only a Member or an Admin of the product decides an edit made in Confluence.";

/** Where the read lands with no edit waiting, or with no version afk holds to set it beside (AFK-14973). */
const EDIT_GONE = "No edit made in Confluence waits on this artefact now.";
const noBase = (base: number | null) => `afk holds no version ${base === null ? "" : `${base} `}of this artefact to set the edit beside.`;

/**
 * *Show the edit* (AFK-14492, the plan's *Written screens* for History's
 * diff): the version afk published, as Confluence was sent it, against the
 * page as afk read it back, drawn as History draws one version against
 * another. Its title names the row's edit until the read lands, and then
 * the edit the read shows, which is the one its decision posts (AFK-14994).
 * A person who steers has ghost *Cancel*, outline *Turn it down* and filled
 * *Take it in*, or *Turn it down* alone, filled, where afk holds no base
 * version to set the edit beside; *Done* alone where the edit is gone, or
 * for a reader who can't decide, with a line saying why. The decision's
 * presses lock until the read lands (AFK-14986).
 */
function EditDialog({ docId, productId, edit, onClose, onDone }: { docId: string; productId: string; edit: ConfluenceEditView; onClose: () => void; onDone: () => Promise<unknown> }) {
  const { data, failure } = useDetail<EditDiffView>(confluenceEditOf(docId), { pollMs: null });
  const landed = editRead(data, edit);
  const { may, busy, error, decide } = useDecide(docId, productId, { pageVersion: (landed ?? edit).pageVersion, onDone, closed: useClosed() });
  const shown = editShown(data);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{whoseEdit(landed ?? edit)} in Confluence</DialogTitle>
          <DialogDescription className="text-xs">{editDescription(shown.base, may)}</DialogDescription>
        </DialogHeader>
        <EditDiff shown={shown.read} failure={failure} absent={shown.absent} />
        {!may && <p className="text-xs text-muted-foreground">{CANT_DECIDE}</p>}
        <PressRefusal line={error} />
        <DialogFooter>
          <EditPresses acts={may && !shown.gone} unbased={shown.unbased} held={!landed} busy={busy} decide={decide} onClose={onClose} />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The edit the read has landed on: the row's or a newer one made in Confluence since the row was read (AFK-14994); null while it is out or has failed, or on an answer kept from an earlier edit (AFK-14986). */
function editRead(data: EditDiffView | null, edit: ConfluenceEditView): EditDiffView["edit"] {
  const read = data?.edit ?? null;
  return read && read.pageVersion >= edit.pageVersion ? read : null;
}

/** What the edit's read gives the dialog: the edit, the base it is set beside, and the words drawn where it is gone or has no base. */
function editShown(data: EditDiffView | null) {
  const read = data?.edit ?? null;
  const gone = data !== null && !read;
  const unbased = !!read && read.parts === null;
  return { read, gone, unbased, absent: absentWords(gone, read), base: read?.parts ? read.base : null };
}

/** The words in place of the edit: gone, or read with no base version to set it beside. */
function absentWords(gone: boolean, read: EditDiffView["edit"]): string | null {
  if (gone) return EDIT_GONE;
  return read && read.parts === null ? noBase(read.base) : null;
}

/** The footer: the dismiss press, live while a press is out, as ✕ and Escape are, then the decision's presses where there is one to make, locked while one is out or the edit isn't read (`held`). */
function EditPresses({ acts, unbased, held, busy, decide, onClose }: { acts: boolean; unbased: boolean; held: boolean; busy: string | null; decide: (d: "take" | "turn_down") => Promise<void>; onClose: () => void }) {
  const locked = held || busy !== null;
  return (
    <>
      <Button variant="ghost" onClick={onClose}>
        {acts ? "Cancel" : "Done"}
      </Button>
      {acts && (
        <Button variant={unbased ? "default" : "outline"} onClick={() => void decide("turn_down")} disabled={locked} focusableWhenDisabled>
          {pressWords(busy, "turn_down")}
        </Button>
      )}
      {acts && !unbased && (
        <Button onClick={() => void decide("take")} disabled={locked} focusableWhenDisabled>
          {pressWords(busy, "take")}
        </Button>
      )}
    </>
  );
}
