"use client";

import { useState } from "react";
import Link from "next/link";
import { Check, Pencil, X } from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type { AmendedDocument } from "@/lib/domain/amendments";
import Loading from "./Loading";
import { useWrite } from "./useWrite";
import { useInboxReadOnly } from "./inbox-read-only";

/** Whose signed document an amendment edits, by the role that drafted it and is told the answer (AFK-1004, AFK-2051, AFK-2421). */
export const AMENDMENT_ROLE: Record<AmendedDocument, string> = {
  ops_manager: "ops manager",
  security_lead: "security lead",
  tech_lead: "tech lead",
  delivery_lead: "delivery lead",
  architect: "architect",
};

type Answer = "accepted" | "rejected" | "redirected";

/**
 * Accept, Decline… and Change it… on a signed document's amendment or first
 * draft (AFK-685, AFK-3547), answered through its route and its Policy
 * approvers' gate wherever it is shown: its Inbox pane, or the Architect
 * page's first drawing. Drawn only where the route manifest lets the reader
 * answer it (`useWrite`): an Admin of its product (AFK-1267).
 *
 * A first draft puts Change it… before Decline…, as board 1 of AFK-3531's
 * design does, and on a phone draws Decline as an icon named "Decline"
 * (board 4). `review`, where given, stands in Accept's place: an
 * Architecture first draft is accepted where it is drawn full size. With no
 * `href` yet, as before the status names the product's page, Loading… stands
 * there instead, and never an Accept (AFK-8508).
 */
function AmendmentAnswers({
  productId,
  productName,
  amendmentId,
  document,
  firstDraft = false,
  review,
  noAccept = false,
  set,
  onActed,
}: {
  productId: string;
  productName: string | undefined;
  amendmentId: string;
  document: AmendedDocument;
  firstDraft?: boolean;
  review?: { href: string } | { href: null; failure: string | null };
  /** Draw Decline and Change it alone (AFK-10265): a change that no longer applies has nothing to accept. */
  noAccept?: boolean;
  /** Every amendment answered with it, by id, as its pane showed them (AFK-13045): the answer settles exactly these, or is refused. */
  set?: string[];
  onActed: () => void;
}) {
  // Answering a policy change is an Admin's of its product (AFK-1267), as the route manifest says.
  const send = useWrite("POST", `/api/products/${encodeURIComponent(productId)}/amendments/${encodeURIComponent(amendmentId)}`, productId);
  const [asking, setAsking] = useState<"rejected" | "redirected" | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  // Where an empty group is filled, linked under its refusal (AFK-3935).
  const [people, setPeople] = useState<string | null>(null);
  const role = AMENDMENT_ROLE[document];

  async function settle(outcome: Answer) {
    if (!send) return;
    setBusy(true);
    setSaid(null);
    setPeople(null);
    // Unlocked however it ends, a request that never reached afk included.
    const res = await send<{ error?: string; people?: string; waiting?: string; amendment?: { outcome: string; note: string | null } }>({
      body: { outcome, ...(outcome === "accepted" ? {} : { note }), ...(set ? { set } : {}) },
    }).finally(() => setBusy(false));
    if (!res.ok) {
      setSaid(res.line);
      setPeople(res.data.people ?? null);
      return;
    }
    // A document that moved since it was drafted, or a first draft's document accepted meanwhile, is refused with nothing written.
    if (res.data.amendment?.outcome === "refused") {
      setSaid(`Not written: ${res.data.amendment.note ?? "the document moved since it was drafted"}. The ${role} has been told.`);
    }
    onActed();
  }

  if (!send) return <p className="text-xs text-muted-foreground">An Admin of {productName ?? "this product"} accepts, declines or changes it.</p>;

  if (asking !== null) {
    return (
      <div className="flex flex-col gap-2">
        <Textarea
          autoFocus
          aria-label={asking === "rejected" ? "Why you decline it" : "What to change"}
          placeholder={`${asking === "rejected" ? "Why not" : "What to change"} — the ${role} ${asking === "rejected" ? "reads this" : "redrafts it"}`}
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
        <div className="flex gap-2">
          <Button onClick={() => void settle(asking)} disabled={busy || !note.trim()}>
            {asking === "rejected" ? (busy ? "Declining…" : "Decline") : busy ? "Sending…" : "Send"}
          </Button>
          <Button variant="ghost" onClick={() => setAsking(null)} disabled={busy}>
            Cancel
          </Button>
        </div>
        {said && <Said said={said} people={people} />}
      </div>
    );
  }

  // On a phone each press grows from a basis of 0: min-w-min holds it at its words'
  // width, where the Button's own 44px minimum would let a narrow row squeeze it (AFK-8488).
  const accept = review?.href === null ? (
    // The page to review it on isn't known yet: Loading…, or why it couldn't be read, beside the other presses (AFK-8508).
    <Loading inline failure={review.failure} name="afk's status" className="self-center text-sm" />
  ) : review ? (
    <Link href={review.href} className={`${buttonVariants()} max-sm:min-h-11 max-sm:min-w-min max-sm:flex-1`}>
      Review it
    </Link>
  ) : (
    <Button onClick={() => void settle("accepted")} disabled={busy} className="max-sm:min-h-11 max-sm:min-w-min max-sm:flex-1">
      {firstDraft && <Check aria-hidden />}
      {busy ? "Writing…" : "Accept"}
    </Button>
  );
  const change = (
    <Button variant="outline" onClick={() => setAsking("redirected")} disabled={busy} className="max-sm:min-h-11 max-sm:min-w-min max-sm:flex-1">
      {firstDraft && <Pencil aria-hidden />}
      Change it…
    </Button>
  );

  return (
    <>
      {firstDraft ? (
        <div className="flex flex-wrap gap-2">
          {/* A phone's order is board 4's: Decline as an icon, then Change it…, then the main press. */}
          <Button variant="outline" size="icon" aria-label="Decline" onClick={() => setAsking("rejected")} disabled={busy} className="size-11 sm:hidden">
            <X aria-hidden />
          </Button>
          <span className="contents max-sm:hidden">{accept}</span>
          {change}
          <Button variant="outline" onClick={() => setAsking("rejected")} disabled={busy} className="max-sm:hidden">
            Decline…
          </Button>
          <span className="contents sm:hidden">{accept}</span>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          {!noAccept && accept}
          <Button variant="outline" onClick={() => setAsking("rejected")} disabled={busy}>
            Decline…
          </Button>
          {change}
        </div>
      )}
      {said && <Said said={said} people={people} />}
    </>
  );
}

/**
 * The answers every amendment's pane draws, or, in a pane its reader only
 * reads (AFK-13843), the line saying who acts in place of the presses.
 */
function AmendmentAnswersGated(props: Parameters<typeof AmendmentAnswers>[0]) {
  const readOnly = useInboxReadOnly();
  if (readOnly) return <p className="text-xs text-muted-foreground">{readOnly}</p>;
  return <AmendmentAnswers {...props} />;
}

export { AmendmentAnswersGated as AmendmentAnswers };

/** What a press came back with, and People's link where an empty group refused it (AFK-3935). */
function Said({ said, people }: { said: string; people: string | null }) {
  return (
    <p className="text-xs text-destructive">
      {said}
      {people && (
        <>
          {" "}
          <Link href={people} className="text-primary underline-offset-2 hover:underline">
            Open People
          </Link>
        </>
      )}
    </p>
  );
}
