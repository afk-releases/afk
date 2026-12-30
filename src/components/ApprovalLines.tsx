"use client";

import { formatDistanceToNowStrict } from "date-fns/formatDistanceToNowStrict";
import { Info } from "lucide-react";
import { ROLE_OR_GROUP_LABEL, type GateState } from "@/lib/domain/delivery-chains";
import type { ReleaseWait } from "@/lib/domain/releases";
import { useDetail } from "@/lib/client-data";
import { ReadFailed } from "./Loading";

/**
 * An approval card's lines (AFK-1041, ADR 0079), as *Inbox: what is waiting
 * on your groups* drew the delivery card: who may approve it here, how many
 * different approvals it needs and who has given one, and how the reader's
 * approval is recorded. A Mac has one person and every number at 1, so it
 * shows nothing there and the card reads as it always did.
 */

/** What `/api/gates` answers of an approval card's gate. */
export interface ApprovalGate extends GateState {
  hub: boolean;
  scope: string;
  you: { id: string; name: string; as: { asRole: string; asSource: string } | null; approved: boolean } | null;
  /** On a stored Delivery item that holds afk's next release, since when (AFK-14846). */
  releaseSince?: string;
  /** Where it holds afk's promotion of the release staging holds, that release and the rung it waits to reach (AFK-15253). */
  releasePromotion?: NonNullable<ReleaseWait["promotion"]>;
}

/** The gate's read, which a Delivery's reasons share (AFK-14591): one fetch per URL. */
export const gateUrl = (gateKey: string) => `/api/gates?key=${encodeURIComponent(gateKey)}`;
export const GATE_POLL_MS = 5000;

const ORDINAL = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth"];

/** "Sam Okafor", "you and Sam Okafor", "Sam, Jo and you". */
function names(list: string[]): string {
  if (list.length <= 1) return list[0] ?? "";
  return `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
}

/** The chip a card heads with while it waits: "1 of 2 approved". */
export function ApprovalCount({ gate }: { gate: Pick<GateState, "approvals" | "needed"> }) {
  if (gate.needed <= 1) return null;
  return (
    <span className="rounded-full bg-warning-soft px-2 py-0.5 text-2xs font-medium text-warning">
      {gate.approvals.length} of {gate.needed} approved
    </span>
  );
}

export default function ApprovalLines({ gateKey, verb = "approval" }: { gateKey: string; verb?: string }) {
  const { data, failure } = useDetail<ApprovalGate>(gateUrl(gateKey), { pollMs: GATE_POLL_MS });
  // A first read that failed says so where the lines go, never as nobody approving (AFK-9161).
  if (failure !== null) return <ReadFailed className="border-t border-border pt-3 text-xs" failure={failure} name="Who approves this" />;
  if (!data || !data.hub) return null;
  const group = `${ROLE_OR_GROUP_LABEL[data.group]}s`;
  const youId = data.you?.id ?? null;
  const members = data.approvers.map((a) => (a.id === youId ? "you" : a.name));
  // "you" leads, as the design's "you and Sam Okafor".
  members.sort((a, b) => (a === "you" ? -1 : b === "you" ? 1 : 0));
  const given = data.approvals.map((a) => (a.person?.id === youId ? "you" : a.name));
  const short = `${ROLE_OR_GROUP_LABEL[data.group].replace(/ approver$/, "")} approvals`;
  const yours = data.you?.approved ? null : ORDINAL[data.approvals.length] ?? null;
  return (
    <div className="flex flex-col gap-2 border-t border-border pt-3 text-xs">
      <p className="text-muted-foreground">
        {group} at {data.scope}: {members.length ? names(members) : "nobody yet"}.
      </p>
      {data.needed > 1 && (
        <div className="flex items-start gap-2 rounded-md bg-muted px-3 py-2">
          <Info aria-hidden className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
          <p>
            <ApprovalCount gate={data} /> {data.scope} needs {data.needed} {short}, from different people.
            {data.approvals.length > 0 &&
              ` ${names(data.approvals.map((a, i) => `${i === 0 && given[i] === "you" ? "You" : given[i]} approved ${formatDistanceToNowStrict(new Date(a.at))} ago`))}.`}
            {data.you?.as && yours && data.approvals.length < data.needed && ` Yours would be the ${yours}.`}
          </p>
        </div>
      )}
      <p className="text-muted-foreground">
        {data.you?.as
          ? data.you.approved
            ? `You approved it, as ${data.you.as.asRole}, from ${data.you.as.asSource}.`
            : `Your ${verb} is recorded as ${data.you.name}, ${data.you.as.asRole} at ${data.scope}, from ${data.you.as.asSource}.`
          : `Only ${group} at ${data.scope} can answer it.`}
      </p>
    </div>
  );
}
