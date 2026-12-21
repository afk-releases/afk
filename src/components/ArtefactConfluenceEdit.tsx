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
import { Diff } from "./DocHistory";
import { ScrollRegion } from "./ScrollRegion";
import Loading from "./Loading";
import PressRefusal from "./PressRefusal";
import { publishOf, type ArtefactPublishView } from "./ArtefactPublish";

/** An edit made in Confluence as the artefact's Confluence row reads it (AFK-14492). */
export type ConfluenceEditView = NonNullable<ArtefactPublishView["edit"]>;

/** The edit with the person's change, as `GET /api/docs/[id]/confluence-edit` answers. */
interface EditDiffView {
  edit: (ConfluenceEditView & { base: number | null; parts: DiffPart[] | null; cut: boolean }) | null;
}

/** The endpoint of an artefact's edit made in Confluence. */
export const confluenceEditOf = (docId: string) => `/api/docs/${encodeURIComponent(docId)}/confluence-edit`;

/** How long a take asks again while gitleaks reads the version it would write, and how often. */
const WAIT_MS = 3 * 60_000;
const ASK_AGAIN_MS = 3_000;

/** What a decision answers: the edit decided, that afk is still checking, or why not. */
type DecideAnswer = { edit?: unknown; checking?: boolean };

/** Whose edit and when, as the row and the dialog name it. */
export const editWords = (e: Pick<ConfluenceEditView, "by" | "at">) => `${e.by ?? "Someone"}'s edit${e.at ? ` of ${momentDayWords(e.at)}` : ""}`;

/** The press, asked again while afk answers that gitleaks is still reading the version a take would write. Throws its refusal. */
async function decided(press: () => Promise<Sent<DecideAnswer>>, stage: (s: string) => void): Promise<void> {
  const until = Date.now() + WAIT_MS;
  for (;;) {
    const res = await press();
    if (!res.ok) throw new Error(res.line);
    if (!res.data.checking) return;
    if (Date.now() >= until) throw new Error("afk was still checking the merged version for secrets after three minutes. Press Take it in again.");
    stage("Checking for secrets…");
    await new Promise((done) => setTimeout(done, ASK_AGAIN_MS));
  }
}

/** *Take it in* and *Turn it down*, for a person who steers on the product: the press, its stage and its refusal. */
function useDecide(docId: string, productId: string, pageVersion: number, onDone: () => Promise<unknown>) {
  const may = mayWrite(useSight(), "POST", confluenceEditOf(docId), { kind: "product", id: productId });
  const post = useWrite("POST", `/api/docs/${encodeURIComponent(docId)}/confluence-edit`, productId);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function decide(decision: "take" | "turn_down") {
    if (!post) return;
    setError(null);
    setBusy(decision === "take" ? "Taking it in…" : "Turning it down…");
    try {
      await decided(() => post<DecideAnswer>({ body: { pageVersion, decision } }), setBusy);
      await onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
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
      {editWords(edit)}, {how} by {d.by} on {momentDayWords(d.at)}. The next Publish writes over the page.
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
  const { may, busy, error, decide } = useDecide(docId, productId, edit.pageVersion, refresh);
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
      {editWords(edit)}, {edit.read ? "read back from Confluence." : "which afk couldn't read back from Confluence."}
      {presses.map((p, i) => (
        <span key={i}>{i === 0 ? " " : " · "}{p}</span>
      ))}
      {error && (
        <span role="alert" className="block text-destructive">
          {error}
        </span>
      )}
      {open && <EditDialog docId={docId} productId={productId} edit={edit} onClose={() => setOpen(false)} onDone={() => refresh().then(() => setOpen(false))} />}
    </>
  );
}

/**
 * *Show the edit* (AFK-14492, the plan's *Written screens* for History's
 * diff): the version afk published, as Confluence was sent it, against the
 * page as afk read it back, drawn as History draws one version against
 * another, with *Take it in* and *Turn it down* for a person who steers.
 */
function EditDialog({ docId, productId, edit, onClose, onDone }: { docId: string; productId: string; edit: ConfluenceEditView; onClose: () => void; onDone: () => Promise<unknown> }) {
  const { data, failure } = useDetail<EditDiffView>(confluenceEditOf(docId), { pollMs: null });
  const { may, busy, error, decide } = useDecide(docId, productId, edit.pageVersion, onDone);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{editWords(edit)} in Confluence</DialogTitle>
          <DialogDescription className="text-xs">
            The page as afk read it back, set beside version {data?.edit?.base ?? "…"} as afk published it. Take it in to write the next version with it; turn it down to keep afk&rsquo;s text, and the next Publish writes over it.
          </DialogDescription>
        </DialogHeader>
        <EditDiff shown={data?.edit ?? null} failed={!!failure} />
        <PressRefusal line={error} />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={busy !== null}>
            Close
          </Button>
          {may && (
            <>
              <Button variant="outline" onClick={() => void decide("turn_down")} disabled={busy !== null} focusableWhenDisabled>
                {pressWords(busy, "turn_down")}
              </Button>
              <Button onClick={() => void decide("take")} disabled={busy !== null} focusableWhenDisabled>
                {pressWords(busy, "take")}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The person's change, drawn as History draws a version's, or why it isn't. */
function EditDiff({ shown, failed }: { shown: EditDiffView["edit"]; failed: boolean }) {
  const body = shown?.parts ? (
    <Diff parts={shown.parts} />
  ) : failed ? (
    <p role="status" className="text-sm text-muted-foreground">
      The edit couldn&rsquo;t be read.
    </p>
  ) : (
    <Loading />
  );
  return (
    <ScrollRegion label="The edit" className="max-h-[60vh] overflow-y-auto">
      {body}
      {shown?.cut && <p className="mt-2 text-xs text-muted-foreground">The edit is longer than afk shows here.</p>}
    </ScrollRegion>
  );
}
