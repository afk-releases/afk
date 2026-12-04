"use client";

import { useState, type ReactNode } from "react";
import { format } from "date-fns/format";
import { ArrowRight, ArrowUp, Check, ChevronLeft, ChevronRight, CornerDownRight, ExternalLink, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useCompactViewport, useDetail } from "@/lib/client-data";
import { ReadFailed } from "./Loading";
import { designPagePath, stillPath } from "@/lib/design-ref";
import { inboxTime } from "@/lib/inbox-format";
import type { InboxItem, Proposal, ProposalAnswer, ProposalArchitecture, ShapeFigures, SplitStep } from "@/lib/domain/activity";
import { ArchitectureChange } from "./ArchitectureViews";
import { RedirectSheet } from "./RedirectSheet";
import { useWrite } from "./useWrite";
import { NOTE_MAX, tooLongWords } from "@/lib/typed-bounds";

/* ---------------------------------------------------------------------------
 * A proposal's Inbox pane (AFK-1951, board *Inbox: a proposal, redrawn on
 * your redirect* of AFK-1909's design). It leads with the design, paged a
 * board at a time, with *Open the design*; then its versions, *Compare with*
 * the one you redirected, and what changed; then the conversation — your
 * answers and messages as bubbles, the product manager's replies as text,
 * since an agent never looks like a person speaking — and a box to ask
 * without redirecting. A proposal that changes the product's shape carries
 * the architect's Architecture change after its own boards (AFK-2432, board 4
 * of AFK-2399's design), drawn before and after, and Accept accepts both.
 * The architect's own proposal, a split or a merge (AFK-2434), is the same
 * item from the architect, with no design: the figures the platform read,
 * then its Architecture section alone. Accept, Redirect and Reject sit along the foot, 44pt
 * on a phone. Each press is a person's alone (`notAPersonRefusal`).
 * ------------------------------------------------------------------------- */

interface Board {
  file: string;
  title: string;
  frame: string;
}

interface ProposalDetail {
  proposal: Proposal;
  boards: Record<string, Board[]>;
  epic: { ref: string; title: string } | null;
  /** The Architecture change it carries (AFK-2432), where it changes the product's shape and the architect is on. */
  architecture: ProposalArchitecture | null;
}

/** One line of the conversation: an answer given on a version, or a message. */
interface Said {
  at: string;
  mine: boolean;
  body: string;
  /** An answer's word, on a bubble: "Redirected version 4". */
  answer: string | null;
}

const ANSWER_WORD: Record<ProposalAnswer, string> = { accepted: "Accepted", rejected: "Rejected", redirected: "Redirected" };

function conversationOf(p: Proposal): Said[] {
  const answers: Said[] = p.versions.flatMap((v) =>
    v.answer && v.answeredAt ? [{ at: v.answeredAt, mine: true, body: v.note ?? "", answer: `${ANSWER_WORD[v.answer]} version ${v.version}` }] : [],
  );
  const messages: Said[] = p.messages.map((m) => ({ at: m.at, mine: m.from === "person", body: m.body, answer: null }));
  return [...answers, ...messages].sort((a, b) => a.at.localeCompare(b.at));
}

/** When, as a line in the conversation reads it: "09:40" today, "8 Oct" before. */
function when(iso: string): string {
  return inboxTime(iso);
}

/** What a press said: a counted Accept as a muted status, a failure as an alert in destructive (AFK-11795). */
function PressLines({ counted, said }: { counted: string | null; said: string | null }) {
  return (
    <>
      {counted && <p role="status" className="text-xs text-muted-foreground">{counted}</p>}
      {said && <p role="alert" className="text-xs text-destructive">{said}</p>}
    </>
  );
}

export function ProposalPane({ item, readOnly, onActed, back }: { item: Pick<InboxItem, "product" | "proposal">; readOnly: boolean; onActed: () => void; back?: ReactNode }) {
  const productId = item.product!.id;
  const id = item.proposal!.id;
  const base = `/api/products/${encodeURIComponent(productId)}/proposals/${encodeURIComponent(id)}`;
  const { data, missing, failure, refresh } = useDetail<ProposalDetail>(base);
  const answer = useWrite("POST", `${base}/answer`, productId);
  const message = useWrite("POST", `${base}/messages`, productId);
  const compact = useCompactViewport();
  const [shown, setShown] = useState<number | null>(null);
  const [compare, setCompare] = useState(false);
  const [page, setPage] = useState(0);
  const [sheet, setSheet] = useState<"redirected" | "rejected" | null>(null);
  const [box, setBox] = useState("");
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  // What a counted Accept did, kept apart from a press's failure (AFK-11795).
  const [counted, setCounted] = useState<string | null>(null);

  if (!data) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {back && <div className="flex shrink-0 items-center gap-2 border-b border-border px-4">{back}</div>}
        {failure && !missing ? (
          <ReadFailed failure={failure} name="This proposal" className="p-4" />
        ) : (
          <p className="p-4 text-sm text-muted-foreground">{missing ? "This proposal is gone." : "Opening the proposal…"}</p>
        )}
      </div>
    );
  }

  const p = data.proposal;
  // The architect's own proposal has no design, only its figures and its Architecture change (AFK-2434).
  const architects = p.fromJob === "architect";
  const sender = architects ? "architect" : "product manager";
  const Sender = architects ? "Architect" : "Product manager";
  const open = p.state === "open" && !readOnly;
  // A wordless Reject whose why the product manager asked: the box answers it.
  const asked = !readOnly && p.state === "rejected" && p.settledNote === null;
  // Redirected, the newest version waits on its redraw: nothing to press until it comes.
  const redrawing = p.state === "open" && p.versions.at(-1)?.answer === "redirected";
  const version = shown ?? p.version;
  const boards = data.boards[String(version)] ?? [];
  const at = Math.min(page, Math.max(0, boards.length - 1));
  const board = boards[at];
  // The version you last redirected, which *Compare with* sets beside this one.
  const redirected = [...p.versions].reverse().find((v) => v.version < version && v.answer === "redirected")?.version ?? null;
  const before = redirected ?? p.versions.filter((v) => v.version < version).at(-1)?.version ?? null;
  const beforeBoards = before ? (data.boards[String(before)] ?? []) : [];
  const beforeBoard = beforeBoards.find((b) => b.file === board?.file) ?? beforeBoards[at];
  const current = p.versions.find((v) => v.version === version);
  const first = p.versions[0];
  const talk = conversationOf(p);

  async function send(outcome: ProposalAnswer, words: string): Promise<string | null> {
    if (!answer) return "You can't answer proposals on this product.";
    const res = await answer<{ error?: string }>({ body: { outcome, ...(words ? { note: words } : {}) } });
    if (!res.ok) return res.line;
    await refresh();
    onActed();
    return null;
  }

  async function accept() {
    setBusy(true);
    setSaid(null);
    setCounted(null);
    if (!answer) {
      setSaid("You can't answer proposals on this product.");
    } else {
      const res = await answer<{ error?: string; waiting?: string }>({ body: { outcome: "accepted" } });
      if (!res.ok) setSaid(res.line);
      // Its architecture needs more approvals: your Accept is counted, and both wait (AFK-2432).
      else if (res.data?.waiting) setCounted(`Your Accept is counted: ${res.data.waiting}. The architecture change needs more approvals before either goes ahead.`);
      else {
        await refresh();
        onActed();
      }
    }
    setBusy(false);
  }

  const boxLong = tooLongWords(box.trim().length, NOTE_MAX);

  async function ask() {
    if (!message || !box.trim() || boxLong) return;
    setBusy(true);
    setSaid(null);
    setCounted(null);
    const res = await message<{ error?: string }>({ body: { body: box.trim() } });
    if (!res.ok) {
      setBusy(false);
      setSaid(res.line);
      return;
    }
    // The press stands until the conversation is read back with the message in it.
    await refresh();
    setBusy(false);
    setBox("");
  }

  const designId = p.designId;
  const still = (v: number, b: Board | undefined, label: string) => (designId ? <BoardStill key={`${v}:${b?.file ?? ""}`} designId={designId} version={v} board={b} label={label} /> : null);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {back && <div className="flex shrink-0 items-center gap-2 border-b border-border px-4">{back}</div>}
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
        <header className="flex flex-col gap-1">
          <div className="flex items-start justify-between gap-3">
            <p className="text-xs text-muted-foreground">
              <span className="font-medium text-foreground">
                {item.product?.name} {sender}
              </span>{" "}
              proposal
            </p>
            {designId && (
              <a
                href={designPagePath(designId, version)}
                target="_blank"
                rel="noreferrer"
                className="inline-flex min-h-11 shrink-0 items-center gap-1 text-xs text-primary hover:underline lg:min-h-0"
              >
                Open the design <ExternalLink aria-hidden className="size-3" />
              </a>
            )}
          </div>
          <h2 className="text-lg leading-snug font-medium">{p.title}</h2>
          <p className="text-xs text-muted-foreground">
            Version {p.version}
            {p.versions.length > 1 && current?.at ? ` · redrawn ${when(p.versions.at(-1)!.at)}` : ""}
            {first ? ` · first proposed ${format(new Date(p.createdAt), "d MMM")}` : ""}
            {p.state !== "open" ? ` · ${p.state}` : ""}
          </p>
        </header>

        {designId && <section aria-label="The design" className="flex flex-col gap-2">
          {compare && before && !compact ? (
            <div className="grid grid-cols-2 gap-2">
              <figure className="flex flex-col gap-1">
                {still(before, beforeBoard, `Version ${before}`)}
                <figcaption className="text-2xs text-muted-foreground">Version {before}</figcaption>
              </figure>
              <figure className="flex flex-col gap-1">
                {still(version, board, `Version ${version}`)}
                <figcaption className="text-2xs text-muted-foreground">Version {version}</figcaption>
              </figure>
            </div>
          ) : compare && before && compact ? (
            still(before, beforeBoard, `Version ${before}`)
          ) : (
            still(version, board, `Version ${version}`)
          )}
          {boards.length > 0 && (
            <div className="flex items-center gap-2 text-xs">
              <Button variant="ghost" size="icon" className="size-11 lg:size-8" aria-label="Previous board" disabled={at === 0} onClick={() => setPage(at - 1)}>
                <ChevronLeft aria-hidden />
              </Button>
              <span className="min-w-0 flex-1">
                <span className="font-medium">{at + 1} of {boards.length}</span> <span className="text-muted-foreground">{board?.title}</span>
              </span>
              <Button variant="ghost" size="icon" className="size-11 lg:size-8" aria-label="Next board" disabled={at >= boards.length - 1} onClick={() => setPage(at + 1)}>
                <ChevronRight aria-hidden />
              </Button>
            </div>
          )}
        </section>}

        <div className="flex flex-col gap-1">
          <p className="text-sm">{p.line}</p>
          {p.points.length > 0 && (
            <ul className="list-disc pl-5 text-sm text-muted-foreground">
              {p.points.map((pt, i) => <li key={i}>{pt}</li>)}
            </ul>
          )}
        </div>

        {p.versions.length > 1 && (
          <section aria-label="Versions" className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-muted-foreground">Versions</span>
            {p.versions.map((v) => (
              <Button
                key={v.version}
                variant={v.version === version ? "secondary" : "outline"}
                size="sm"
                className="min-h-11 min-w-11 lg:min-h-8 lg:min-w-8"
                aria-pressed={v.version === version}
                onClick={() => {
                  setShown(v.version === p.version ? null : v.version);
                  setCompare(false);
                }}
              >
                {v.version}
              </Button>
            ))}
            {before && (
              <Button variant="ghost" size="sm" className="ml-auto min-h-11 text-primary lg:min-h-8" aria-pressed={compare} onClick={() => setCompare(!compare)}>
                {compare ? (compact ? `Back to ${version}` : "Stop comparing") : `Compare with ${before}`}
              </Button>
            )}
          </section>
        )}

        {current && current.changed.length > 0 && (
          <section aria-label="What changed" className="flex flex-col gap-1">
            <h3 className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">What changed</h3>
            <ul className="list-disc pl-5 text-sm">
              {current.changed.map((c, i) => <li key={i}>{c}</li>)}
            </ul>
          </section>
        )}

        {p.figures && <FiguresSection figures={p.figures} />}

        {data.architecture && <ArchitectureSection architecture={data.architecture} productName={item.product?.name} />}

        {data.epic && (
          <p className="text-sm text-muted-foreground">
            Filed as <a href={`/todos/${data.epic.ref}`} className="font-mono text-xs text-primary hover:underline">{data.epic.ref}</a> {data.epic.title}
          </p>
        )}

        {(talk.length > 0 || open || asked) && (
          <section aria-label="Conversation" className="flex flex-col gap-3">
            <h3 className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">Conversation</h3>
            {talk.map((s, i) =>
              s.mine ? (
                <div key={i} className="ml-8 flex flex-col items-end gap-1">
                  <div className="rounded-2xl rounded-br-sm bg-primary/15 px-3 py-2 text-sm">
                    {s.answer && (
                      <p className="flex items-center gap-1 text-xs text-primary">
                        <CornerDownRight aria-hidden className="size-3" />
                        {s.answer}
                      </p>
                    )}
                    {s.body && <p className="whitespace-pre-wrap">{s.body}</p>}
                  </div>
                  <span className="text-2xs text-muted-foreground">You · {when(s.at)}</span>
                </div>
              ) : (
                <div key={i} className="flex gap-2">
                  <span aria-hidden className="mt-1.5 size-1.5 shrink-0 rounded-full bg-muted-foreground" />
                  <div className="flex flex-col gap-0.5">
                    <span className="text-2xs text-muted-foreground">
                      {Sender} · {when(s.at)}
                    </span>
                    <p className="text-sm whitespace-pre-wrap">{s.body}</p>
                  </div>
                </div>
              ),
            )}
            {(open || asked) && message && (
              <div className="flex items-end gap-2 rounded-lg border border-border bg-background p-2 focus-within:ring-2 focus-within:ring-ring">
                <Textarea
                  aria-label={asked ? "Say why you rejected it" : `Ask the ${sender} about this`}
                  placeholder={asked ? "Say why you rejected it…" : `Ask the ${sender} about this…`}
                  value={box}
                  onChange={(e) => setBox(e.target.value)}
                  className="min-h-11 flex-1 resize-none border-0 bg-transparent p-1 text-sm shadow-none focus-visible:ring-0 lg:min-h-9"
                  disabled={busy}
                />
                <Button size="icon" variant="outline" className="size-11 lg:size-8" aria-label={`Send to the ${sender}`} disabled={busy || !box.trim() || !!boxLong} onClick={() => void ask()}>
                  <ArrowUp aria-hidden />
                </Button>
              </div>
            )}
            {(open || asked) && message && boxLong && <p className="text-xs text-destructive">{boxLong}</p>}
          </section>
        )}
        <PressLines counted={counted} said={said} />
      </div>

      {open && redrawing && (
        <p className="shrink-0 border-t border-border px-4 py-3 text-xs text-muted-foreground">
          You redirected version {p.version}. The {sender} is redrawing it, and this item comes back with the new version.
        </p>
      )}
      {open && !redrawing && answer && (
        <footer className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          {compact ? (
            <>
              <Button variant="outline" size="icon" className="size-11" aria-label="Reject" disabled={busy} onClick={() => setSheet("rejected")}>
                <X aria-hidden />
              </Button>
              <Button variant="outline" className="min-h-11 flex-1" disabled={busy} onClick={() => setSheet("redirected")}>
                <CornerDownRight aria-hidden /> Redirect…
              </Button>
              <Button className="min-h-11 flex-1" disabled={busy} onClick={() => void accept()}>
                <Check aria-hidden /> Accept
              </Button>
            </>
          ) : (
            <>
              <Button disabled={busy} onClick={() => void accept()}>
                <Check aria-hidden /> {busy ? "Sending…" : "Accept"}
              </Button>
              <Button variant="outline" disabled={busy} onClick={() => setSheet("redirected")}>
                <CornerDownRight aria-hidden /> Redirect…
              </Button>
              <Button variant="ghost" disabled={busy} onClick={() => setSheet("rejected")}>
                <X aria-hidden /> Reject
              </Button>
              <p className="min-w-48 flex-1 text-xs text-muted-foreground">
                {architects ? (
                  "Accept writes the proposed architecture, and the architect files the work that builds it."
                ) : (
                  <>
                    Accept, and the product manager files the build and places it where What to place next showed it.
                    {data.architecture?.state === "pending" && data.architecture.views ? " Accept also accepts the architecture change." : ""}
                  </>
                )}
              </p>
            </>
          )}
        </footer>
      )}

      <RedirectSheet
        open={sheet === "redirected"}
        onClose={() => setSheet(null)}
        title={`Redirect: ${p.title}`}
        what={`The ${sender} redraws it to your words, and this item refreshes with the new version.`}
        placeholder="What should change"
        send={`Send to the ${sender}`}
        onSend={(words) => send("redirected", words)}
        most={NOTE_MAX}
      />
      <RedirectSheet
        open={sheet === "rejected"}
        onClose={() => setSheet(null)}
        title={`Reject: ${p.title}`}
        what={`It closes. The ${sender} reads why, and asks you here if you leave it blank.`}
        placeholder="Why not (optional)"
        send="Reject"
        wordsOptional
        onSend={(words) => send("rejected", words)}
        most={NOTE_MAX}
      />
    </div>
  );
}

/**
 * *Architecture* (board 4): the architect's change of shape the proposal
 * carries, each view it changes before and after, and what changes. *Who was
 * asked* joins it with AFK-2429.
 */
function ArchitectureSection({ architecture, productName }: { architecture: ProposalArchitecture; productName?: string }) {
  return (
    <section aria-label="Architecture" className="flex flex-col gap-2 border-t border-border pt-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">
          Architecture <span className="normal-case tracking-normal">· drawn by {productName ? `${productName} ` : ""}architect</span>
        </h3>
        <a href={`/todos/${architecture.trust.ref}`} className="inline-flex min-h-11 items-center gap-1 text-xs text-primary hover:underline lg:min-h-0">
          Open the change <ArrowRight aria-hidden className="size-3" />
        </a>
      </div>
      {architecture.views ? (
        <ArchitectureChange before={architecture.views.before} after={architecture.views.after} productName={productName} />
      ) : (
        <p className="text-sm text-muted-foreground">{architecture.trust.title}</p>
      )}
      {architecture.state === "pending" && !architecture.views && (
        <p className="text-xs text-muted-foreground">
          It can&apos;t be drawn: the Architecture has changed since the architect drew it, so it no longer applies. Accept asks the architect to redraw it, and the
          proposal waits for that.
        </p>
      )}
      {architecture.state === "accepted" && <p className="text-xs text-muted-foreground">The architecture change was accepted with the proposal.</p>}
      {architecture.state === "settled" && <p className="text-xs text-muted-foreground">The architecture change is no longer open: someone declined it, or the architect closed it.</p>}
    </section>
  );
}

const STEP_WORDS: Record<SplitStep, string> = {
  repo: "a repo of its own in this product",
  chain: "a delivery chain of its own",
  runtime: "a runtime and data of its own",
};

/** Minutes as a figure reads them: "7.3 min". */
const minutes = (ms: number | null) => (ms === null ? "an unknown time" : `${Math.round(ms / 6_000) / 10} min`);

/**
 * *The figures* on the architect's proposal (AFK-2434), as the platform read
 * them, each figure with its words: the lane and the part's boundary for a
 * split, the share of changes the two repos share for a merge.
 */
function FiguresSection({ figures }: { figures: ShapeFigures }) {
  const read = format(new Date(figures.at), "d MMM, HH:mm");
  return (
    <section aria-label="The figures" className="flex flex-col gap-1 border-t border-border pt-3">
      <h3 className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">
        The figures <span className="normal-case tracking-normal">· read {read}</span>
      </h3>
      {figures.kind === "split" ? (
        <ul className="list-disc pl-5 text-sm">
          <li>
            Split {figures.part.name}
            {/* Its directory, where its name doesn't already say it. */}
            {figures.part.dir && figures.part.dir !== figures.part.name ? <span className="font-mono text-xs"> {figures.part.dir}/</span> : null} into{" "}
            {STEP_WORDS[figures.step]}.
          </li>
          <li>
            The {figures.lane.repo} lane was over in {figures.lane.over} of the {figures.lane.busyHours} busy hours in the last 7 days: more landings were asked than it could land in the hour. Each held
            it for {minutes(figures.lane.holdMs)} at the median, and at most {figures.lane.peak} were asked in one hour.
          </li>
          {figures.lane.queue && (
            <li>
              Landings queued for {minutes(figures.lane.queue.nowMs)} at the median in the last 7 days, against {minutes(figures.lane.queue.thenMs)} the 7 days before, while the checks didn&apos;t slow.
            </li>
          )}
          <li>
            {figures.part.crossed} of the {figures.part.touching} recent changes to {figures.part.name} also changed something outside it.
          </li>
        </ul>
      ) : (
        <ul className="list-disc pl-5 text-sm">
          <li>
            Merge {figures.pair.a} and {figures.pair.b}.
          </li>
          <li>
            {figures.pair.both} of the {figures.pair.either} recent changes to either also changed the other, each one landing twice, in order.
          </li>
        </ul>
      )}
    </section>
  );
}

/** One board's still, or a frame saying there is none yet where it was never rendered. */
export function BoardStill({ designId, version, board, label }: { designId: string; version: number; board: Board | undefined; label: string }) {
  const [missing, setMissing] = useState(false);
  if (!board || missing) {
    return (
      <span className="flex aspect-video w-full items-center justify-center rounded-md border border-border text-xs text-muted-foreground">
        {board ? `No still yet of ${board.title}` : "No boards"}
      </span>
    );
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={stillPath(designId, version, board.file)}
      alt={`${label}: ${board.title}`}
      onError={() => setMissing(true)}
      className="w-full rounded-md border border-border bg-background object-contain"
    />
  );
}
