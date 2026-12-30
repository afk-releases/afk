"use client";

import { ArchitectureChange, TextFold } from "./ArchitectureViews";
import { createContext, Fragment, useContext, type ReactNode } from "react";
import Markdown from "./Markdown";
import { Badge } from "@/components/ui/badge";
import { ARCHITECTURE_TITLE } from "@/lib/domain/sessions";
import {
  asRecord,
  basename,
  str,
  toolDisplayName,
  OPS_POLICY_TOOL,
  DECLARED_TOOL_CARD,
  DELIVERY_TOOL,
  DRAFTED_TODO_CARD,
  REPO_GUARDS_CARD,
  UPSTREAM_ISSUE_CARD,
} from "@/lib/transcript";
import { ScrollRegion } from "./ScrollRegion";
import { ChangeSetText } from "./ChangeSetText";
import { Unblocks } from "./Unblocks";
import RefText from "./RefText";
import { cardKind } from "@/lib/stored-card";
import { mergeWhen } from "@/lib/pull-requests/record";
import { useDetail } from "@/lib/client-data";
import { ROLE_OR_GROUP_LABEL } from "@/lib/domain/delivery-chains";
import { approvalWorded } from "@/lib/approval-words";
import { sinceWords } from "@/lib/moment-words";
import type { PlaceRung, ReleaseWait } from "@/lib/domain/releases";
import { GATE_POLL_MS, gateUrl, type ApprovalGate } from "./ApprovalLines";

/*
 * What a permission card shows of the call it asks about: its header, the
 * body drawn for each kind of proposal, and the footer that says what Yes and
 * No do. `PermissionCard` (QuestionCard.tsx) frames it; the transcript's own
 * tool rows share `Chevron` and `EditDiff` with it.
 */

export function Chevron() {
  return (
    <svg
      className="cc-chevron shrink-0"
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M6 4l4 4-4 4" />
    </svg>
  );
}

/** Lines an Edit adds and removes — the diff bar, and its collapsed summary. */
export function editCounts(input: unknown): { added: number; removed: number } {
  const i = asRecord(input);
  const oldStr = str(i.old_string);
  const newStr = str(i.new_string);
  return {
    added: newStr ? newStr.split("\n").length : 0,
    removed: oldStr ? oldStr.split("\n").length : 0,
  };
}

/**
 * An edit as the strings it swaps. A transcript's Edit row clips each side to
 * a glance; `whole` shows every line, for a card that asks someone to accept
 * the edit, where a clipped line is one accepted unread (AFK-2028).
 */
export function EditDiff({
  input,
  whole = false,
  ...rest
}: { input: unknown; whole?: boolean } & React.HTMLAttributes<HTMLDivElement>) {
  const i = asRecord(input);
  const oldStr = str(i.old_string);
  const newStr = str(i.new_string);
  if (!oldStr && !newStr) return null;
  const { added, removed } = editCounts(input);
  return (
    <div {...rest} className="mt-2 mr-2 rounded-[5px] border border-border bg-card overflow-hidden">
      <div className="flex items-center gap-2 border-b border-border px-2 py-1 font-mono text-2xs">
        <span className="text-success">+{added}</span>
        <span className="text-destructive">-{removed}</span>
      </div>
      {oldStr && (
        <pre className={`${whole ? "" : "cc-clip "}px-2 py-1 font-mono text-2xs whitespace-pre-wrap break-words text-destructive/90 border-b border-border`}>
          {oldStr}
        </pre>
      )}
      {newStr && (
        <pre className={`${whole ? "" : "cc-clip "}px-2 py-1 font-mono text-2xs whitespace-pre-wrap break-words text-success/90`}>
          {newStr}
        </pre>
      )}
    </div>
  );
}

/**
 * What Yes and No do, where a card says so outside its scroller (AFK-1348):
 * pinned above the buttons, so a long body never folds it out of sight of
 * the person about to press one.
 */
export function permissionFooter(toolName: string, input: unknown): ReactNode {
  const i = asRecord(input);
  if (toolName === DRAFTED_TODO_CARD) {
    return <>Yes files this todo as written. No files nothing, and your reason is written into {str(i.from)}&rsquo;s body.</>;
  }
  if (toolName === UPSTREAM_ISSUE_CARD) {
    return <>Yes files this issue as written, where anyone can read it. No files nothing.</>;
  }
  return null;
}

/** Whose documents a signed document is among, as a move's header names them. */
const SIGNED_DOC_OWNER: Record<string, string> = {
  "Ops policy": "the ops manager",
  "Security standard": "the security lead",
  "Balance standard": "the delivery lead",
  "Quality register": "the tech lead",
  Architecture: "the architect",
};

/** What a signed document is once accepted, as its card's footer says it. */
const SIGNED_DOC_STANDS: Record<string, string> = {
  "Security standard": "the rule the security lead and every delivery judge against",
  "Balance standard": "the rule the delivery lead orders upkeep by",
  "Quality register": "the targets every change to this product is held to",
  Architecture: "the product's shape, which the architect's weekly check measures the repos against",
};

export function permissionHeader(toolName: string, input: unknown): ReactNode {
  const i = asRecord(input);
  const path = <span className="font-mono">{basename(str(i.file_path))}</span>;
  if (toolName === OPS_POLICY_TOOL) {
    const document = str(i.document) || "Ops policy";
    const whose = `${str(i.product)}'s ${document}`;
    const owner = SIGNED_DOC_OWNER[document] ?? "the ops manager";
    if (i.action === "move") return <>Move {whose} out of {owner}'s documents?</>;
    if (i.action === "delete") return <>Delete {whose}?</>;
    return <>Accept this change to {whose}?</>;
  }
  if (toolName === DRAFTED_TODO_CARD) return <>File this todo on {str(i.product)}?</>;
  if (toolName === UPSTREAM_ISSUE_CARD) return <>File this issue in {str(i.product)}&rsquo;s public tracker?</>;
  if (toolName === DECLARED_TOOL_CARD) {
    if (i.kind === "call") {
      const asks = Array.isArray(i.asks) ? i.asks.map(String).join(", ") : "";
      return <>Run <span className="font-mono">{str(i.tool)}</span> on {str(i.product)}&rsquo;s {str(i.step)}, with {asks}?</>;
    }
    const what = <span className="font-mono">{str(i.name)}</span>;
    if (i.action === "remove") return <>Remove the tool {what} from {str(i.product)}?</>;
    if (i.action === "change") return <>Change the tool {what} on {str(i.product)}?</>;
    return <>Declare the tool {what} on {str(i.product)}?</>;
  }
  if (toolName === REPO_GUARDS_CARD) return <>Loosen <span className="font-mono">{str(i.repo)}</span>&rsquo;s guards on {str(i.product)}?</>;
  if (toolName === DELIVERY_TOOL) {
    const what = <span className="font-mono">{str(i.target ?? i.name)}</span>;
    if (i.kind === "delivery") return <>Deliver {str(i.version).slice(0, 7)} to {what} on {str(i.product)}?</>;
    if (i.kind === "remote") {
      const repo = <span className="font-mono">{str(i.repo)}</span>;
      if (i.action === "remove") return <>Clear {repo}&rsquo;s remote on {str(i.product)}?</>;
      if (i.action === "change") return <>Move {repo}&rsquo;s remote on {str(i.product)}?</>;
      return <>Give {repo} a remote on {str(i.product)}?</>;
    }
    if (i.kind === "release-branch") {
      const repo = <span className="font-mono">{str(i.repo)}</span>;
      if (i.action === "remove") return <>Stop releasing {repo} into main on {str(i.product)}?</>;
      if (i.action === "change") return <>Move {repo}&rsquo;s release branch on {str(i.product)}?</>;
      return <>Release {repo} into main through a reviewed pull request on {str(i.product)}?</>;
    }
    if (i.kind === "pull-requests") {
      const repo = <span className="font-mono">{str(i.repo)}</span>;
      if (i.action === "remove") return <>Land {repo} straight onto main again on {str(i.product)}?</>;
      if (i.action === "change") return <>Change how afk merges {repo}&rsquo;s pull requests on {str(i.product)}?</>;
      return <>Land {repo} through pull requests on {str(i.product)}?</>;
    }
    if (i.kind === "push-branch") {
      const repo = <span className="font-mono">{str(i.repo)}</span>;
      if (i.action === "remove") return <>Push {repo} to main again on {str(i.product)}?</>;
      if (i.action === "change") return <>Move the branch afk pushes {repo} to on {str(i.product)}?</>;
      return <>Push {repo} to a branch of its own instead of main on {str(i.product)}?</>;
    }
    if (i.kind === "places") return <>Set where {Array.isArray(i.places) ? i.places.length : 0} delivery targets stand on {str(i.product)}?</>;
    if (i.kind === "targets") return <>Change {Array.isArray(i.targets) ? i.targets.length : 0} delivery targets on {str(i.product)}?</>;
    if (i.kind === "chains") return <>Change {Array.isArray(i.chains) ? i.chains.length : 0} delivery chains on {str(i.product)}?</>;
    if (i.kind === "chain") {
      if (i.action === "remove") return <>Remove the delivery chain {what} from {str(i.product)}?</>;
      if (i.action === "change") return <>Change the delivery chain {what} on {str(i.product)}?</>;
      return <>Make {what} a delivery chain on {str(i.product)}?</>;
    }
    if (i.action === "remove") return <>Remove the delivery target {what} from {str(i.product)}?</>;
    if (i.action === "change") return <>Change the delivery target {what} on {str(i.product)}?</>;
    return <>Make {what} a delivery target on {str(i.product)}?</>;
  }
  switch (toolName) {
    case "Edit":
      return <>Make this edit to {path}?</>;
    case "Write":
      return <>Allow write to {path}?</>;
    case "Read":
      return <>Allow reading from {path}?</>;
    case "Bash":
      return <>Allow this Bash command?</>;
    case "Glob":
      return <>Allow this glob search?</>;
    case "Grep":
      return <>Allow this grep?</>;
    case "WebFetch":
      return <>Allow fetching this url?</>;
    case "WebSearch":
      return <>Allow searching for this query?</>;
    default:
      return (
        <>
          Do you want to proceed with <strong>{toolDisplayName(toolName)}</strong>?
        </>
      );
  }
}

/**
 * A write to the Ops policy, drawn whole (AFK-437, adr/0046), or to the
 * Security standard, which changes the same way (AFK-992). The document
 * changes only on this card, so it shows exactly what would be written: an
 * edit as the strings it swaps, a rewrite or a new document as its whole
 * body, and a move or a delete as the document it takes away.
 */
function PolicyProposalBody({ input }: { input: unknown }) {
  const i = asRecord(input);
  const current = i.current ? asRecord(i.current) : null;
  const proposed = i.proposed ? asRecord(i.proposed) : null;
  const edit = i.edit ? asRecord(i.edit) : null;
  const renamed = current && proposed && str(current.title) !== str(proposed.title);
  const takenAway = i.action === "move" || i.action === "delete";
  const document = str(i.document) || "Ops policy";
  const ops = document === "Ops policy";
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <Badge className="border border-border bg-transparent text-foreground">{document}</Badge>
        {edit?.replaceAll === true && (
          <span className="text-2xs text-muted-foreground">every occurrence</span>
        )}
      </div>
      {renamed && (
        <p className="text-sm">
          <span className="text-muted-foreground line-through">{str(current.title)}</span> →{" "}
          {str(proposed.title)}
        </p>
      )}
      {document === ARCHITECTURE_TITLE && proposed && !edit && !takenAway ? (
        // A rewrite while the user is here: its views drawn, the text folded
        // beneath. A first drawing is an Inbox item, never a card (AFK-3547).
        <>
          <ArchitectureChange before={current ? str(current.content) : null} after={str(proposed.content)} productName={str(i.product) || undefined} />
          <TextFold>
            <p className="rounded border border-border bg-card px-2 py-1.5 font-mono text-xs whitespace-pre-wrap">{str(proposed.content)}</p>
          </TextFold>
        </>
      ) : edit ? (
        <EditDiff whole input={{ old_string: edit.oldString, new_string: edit.newString }} />
      ) : takenAway ? (
        <p className="rounded border border-border bg-card px-2 py-1.5 text-sm whitespace-pre-wrap text-muted-foreground line-through">
          {str(current?.content)}
        </p>
      ) : (
        proposed &&
        str(proposed.content) !== str(current?.content) && (
          <p className="rounded border border-border bg-card px-2 py-1.5 text-sm whitespace-pre-wrap">
            {str(proposed.content)}
          </p>
        )
      )}
      <p className="text-2xs text-muted-foreground">
        {!ops
          ? takenAway
            ? `It stops being the ${document}, and no signed document replaces it.`
            : `Accepting records it as accepted: it is ${SIGNED_DOC_STANDS[document] ?? "what this product is held to"}, until you accept a change.`
          : takenAway
          ? "It stops being the Ops policy, and nothing licenses sessions' acts until you accept another."
          : i.action === "update" && current
            ? "This replaces the whole policy. Accepting records it as accepted, and sessions act on it from then on."
            : "Accepting records it as accepted, and sessions act on it from then on."}
      </p>
    </div>
  );
}

/**
 * A declared tool's card (AFK-991): its declaration word for word, as it is
 * now and as it would be (old then new, not a diff), since what sessions may
 * run on a delivered environment is exactly this; or a call using an "ask"
 * argument, with what it runs and where.
 */
function DeclaredToolCardBody({ input }: { input: unknown }) {
  const i = asRecord(input);
  const block = "rounded border border-border bg-card px-2 py-1.5 font-mono text-xs whitespace-pre-wrap break-words max-h-72 overflow-y-auto";
  const lines = (v: unknown) => (Array.isArray(v) ? v.map(String).join("\n") : "");
  const badge = cardKind(DECLARED_TOOL_CARD, i);
  if (i.kind === "call") {
    const asks = Array.isArray(i.asks) ? i.asks.map(String) : [];
    return (
      <div className="flex flex-col gap-1.5">
        <Badge className="w-fit border border-border bg-transparent text-foreground">{badge}</Badge>
        <ScrollRegion as="pre" label={badge} className={block}>{lines(i.lines)}</ScrollRegion>
        <p className="text-2xs text-muted-foreground">
          {asks.join(", ")} {asks.length === 1 ? "is an argument" : "are arguments"} that needs your yes each time {asks.length === 1 ? "it is" : "they are"} used. Yes runs exactly this, once.
        </p>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1.5">
      <Badge className="w-fit border border-border bg-transparent text-foreground">{badge}</Badge>
      {i.current != null && i.proposed != null && <p className="text-2xs text-muted-foreground">Now</p>}
      {i.current != null && (
        <ScrollRegion as="pre" label={i.proposed != null ? "Now" : badge} className={`${block} ${i.proposed ? "" : "line-through"} text-muted-foreground`}>
          {lines(i.current)}
        </ScrollRegion>
      )}
      {i.current != null && i.proposed != null && <p className="text-2xs text-muted-foreground">Would be</p>}
      {i.proposed != null && (
        <ScrollRegion as="pre" label={i.current != null ? "Would be" : badge} className={block}>
          {lines(i.proposed)}
        </ScrollRegion>
      )}
      <p className="text-2xs text-muted-foreground">
        {i.proposed == null
          ? "Nobody can call it any more. Past calls stay on record."
          : "Once you accept, sessions with the jobs named for each step can run it there, inside what is deployed and as the credential named."}
      </p>
    </div>
  );
}

/**
 * A delivery card (AFK-636): a reserved delivery's change set word for word,
 * since what runs is exactly this and nothing else; or a delivery target as
 * it stands and as it would be, since a target decides what a delivery can
 * reach. A sibling of the declared tool's card above.
 */
/**
 * An issue for another team's public tracker (AFK-2655): the tracker and
 * place, the work it is for, and the issue word for word, footer included,
 * since everyone on the internet reads what Yes files.
 */
function UpstreamIssueBody({ input }: { input: unknown }) {
  const i = asRecord(input);
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <Badge className="border border-border bg-transparent text-foreground">{cardKind(UPSTREAM_ISSUE_CARD, i)}</Badge>
        <span className="text-2xs text-muted-foreground">
          {str(i.tracker)}
          {str(i.for) ? <RefText text={` · for ${str(i.for)}`} /> : ""}
        </span>
      </div>
      {Object.keys(asRecord(i.fields)).length > 0 && (
        <p className="text-2xs text-muted-foreground">
          {Object.entries(asRecord(i.fields))
            .map(([k, v]) => `${k.replace(/_/g, " ")}: ${str(v)}`)
            .join(" · ")}
        </p>
      )}
      <div className="rounded border border-border bg-card px-2 py-1.5">
        <p className="text-sm font-bold">{str(i.title)}</p>
        <div className="mt-1 text-xs">
          <Markdown>{str(i.body)}</Markdown>
        </div>
      </div>
    </div>
  );
}

/**
 * A drafted loose end (AFK-1162): what its Do found, and the todo it drafted
 * for it, which Yes files as written. Its Do has closed, so nothing waits on
 * the answer but the draft itself.
 */
function DraftedTodoBody({ input }: { input: unknown }) {
  const i = asRecord(input);
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <Badge className="border border-border bg-transparent text-foreground">{cardKind(DRAFTED_TODO_CARD, i)}</Badge>
        <span className="text-2xs text-muted-foreground">
          found by <RefText text={str(i.from)} />
          {/* The epic Yes files it into (AFK-1337): the origin's, where its forward named one. */}
          {str(i.epic) ? <RefText text={` · files into ${str(i.epic)}${str(i.epicTitle) ? ` ${str(i.epicTitle)}` : ""}`} /> : ""}
        </span>
      </div>
      {str(i.finding) && (
        <div className="text-xs text-muted-foreground">
          <Markdown>{str(i.finding)}</Markdown>
        </div>
      )}
      {str(asRecord(i.passedOn).by) && (
        <p className="text-2xs text-muted-foreground">
          {str(asRecord(i.passedOn).by)} passed it on{str(asRecord(i.passedOn).why) ? `: ${str(asRecord(i.passedOn).why)}` : ""}
        </p>
      )}
      <div className="rounded border border-border bg-card px-2 py-1.5">
        <p className="text-sm font-bold">{str(i.title)}</p>
        {str(i.body) && (
          <div className="mt-1 text-xs">
            <Markdown>{str(i.body)}</Markdown>
          </div>
        )}
      </div>
    </div>
  );
}

/** Who waits on a delivery, as its card's input carries them (AFK-1925); nothing where it names none. */
function waitingOf(v: unknown): { id: string; ref: string; title: string }[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((w) => {
    const r = asRecord(w);
    return typeof r.ref === "string" ? [{ id: r.ref, ref: r.ref, title: str(r.title) }] : [];
  });
}

/** What a delivery's card says of the pinned list its saved plan matched (AFK-7276); null where the target names none. */
export function pinnedOf(v: unknown): string | null {
  const p = asRecord(v);
  if (typeof p.file !== "string" || typeof p.lines !== "number") return null;
  return `The plan matches the ${p.lines === 1 ? "1 change" : `${p.lines} changes`} pinned in ${p.file}, and Yes applies that plan alone.`;
}

/** Whom a Delivery's reasons name (AFK-14591): "you" and "your" to a reader who may approve it, the group to anyone else. */
export interface DeliveryWho {
  whom: string;
  whose: string;
}

/** A reader who may approve the Delivery, and a Mac's one person. */
export const YOU_APPROVE: DeliveryWho = { whom: "you", whose: "your" };

/** The group a Delivery is addressed to, by its Inbox label: "the Production approvers". */
export const groupWho = (label: string): DeliveryWho => ({ whom: `the ${label}s`, whose: `the ${label}s'` });

/** Whether the gate's reader may approve: a Mac's one person, or one whose approval it records, as `ApprovalLines` tells them apart. */
const mayApprove = (gate: ApprovalGate) => !gate.hub || !!gate.you?.as;

/**
 * Whom the Delivery whose gate `gateKey` opens names, read as `ApprovalLines`
 * tells its reader apart (AFK-14591): `YOU_APPROVE` on a Mac and to a reader
 * whose approval it records, its group's words to anyone else, and while the
 * gate is unread or its read failed, never *you*.
 */
function deliveryWhoOf(data: ApprovalGate | undefined | null): DeliveryWho {
  if (data && mayApprove(data)) return YOU_APPROVE;
  return groupWho(ROLE_OR_GROUP_LABEL[data?.group ?? "production"]);
}

/**
 * Whether the card is drawn in a Delivery item's pane in the Inbox
 * (AFK-14846): only there does it say that afk's next release waits on it.
 * The session's own transcript draws the same card from the same gate, and
 * leaves it as asked.
 */
export const InInboxPane = createContext(false);

/** The place the release target's rung names, as Releases words it (AFK-15253). */
const RUNG_PLACE: Record<PlaceRung, string> = { staging: "staging", production: "production", released: "the release channel" };

/** The line a Delivery item's pane in the Inbox draws while it holds afk's next release (AFK-14846), or afk's promotion of the release staging holds (AFK-15253). */
export function releaseWaitWords({ since, promotion }: ReleaseWait): string {
  if (!promotion) return `afk's next release has waited on this since ${sinceWords(since)}; staging takes no new build until it's answered.`;
  const to = promotion.rung ? RUNG_PLACE[promotion.rung] : "the next place";
  return `${promotion.repo} ${promotion.sha.slice(0, 7)} has waited on this since ${sinceWords(since)} to go from staging to ${to}; staging takes no new build while it waits.`;
}

/** What the gate's read says of the release an item holds, as the pane's line takes it; null where it holds none. */
const releaseWaitOf = (data: ApprovalGate | undefined | null): ReleaseWait | null =>
  data?.releaseSince ? { since: data.releaseSince, ...(data.releasePromotion ? { promotion: data.releasePromotion } : {}) } : null;

/**
 * Why a delivery's card went up where no `ask` reserves its target (AFK-6372):
 * what an `ask-destructive` line reserves destroys (AFK-8360), then the
 * Delivery dangers its production change set carries, then the restarts of a
 * data store an `ask-data` line's staging didn't show (AFK-9439); or what
 * makes a rollback a person's. Each line as the gate words it, the kept
 * changes' approval as `who` reads it, since they are stored for every
 * reader (AFK-14591); empty where the policy reserves the target, whose card
 * says so instead. Each reason names `who`: *you* only to a reader who may
 * approve it.
 */
export function deliveryWhy(i: Record<string, unknown>, who: DeliveryWho = YOU_APPROVE): { says: string; lines: string[] }[] {
  const lines = (v: unknown) => (Array.isArray(v) ? v.filter((l): l is string => typeof l === "string" && l !== "") : []);
  const { whom, whose } = who;
  const why: { says: string; lines: string[] }[] = [];
  // Row W7 of AFK-9415's plan (AFK-9443): the one Delivery a production release still puts to a person.
  const deletes = lines(i.deletes);
  if (deletes.length) why.push({ says: `The Ops policy keeps for ${whom} a delete of something that holds data, and this change set makes one:`, lines: deletes });
  // What the step's `changes` patterns keep for a Production approver (AFK-9593), worded as W7 words a delete.
  const kept = lines(i.kept).map((l) => approvalWorded(l, whose));
  if (kept.length) why.push({ says: `The delivery chain keeps changes to these for ${whose} approval, and this change set makes one:`, lines: kept });
  const destructive = lines(i.destructive);
  if (destructive.length) why.push({ says: `The Ops policy reserves to ${whom} a change set that destroys something, and this one does:`, lines: destructive });
  const dangers = lines(i.dangers);
  if (dangers.length) {
    why.push({ says: `This change set carries ${dangers.length === 1 ? "a Delivery danger" : `${dangers.length} Delivery dangers`}, which the Security standard reserves to ${whom}:`, lines: dangers });
  }
  const restarts = lines(i.restarts);
  if (restarts.length) why.push({ says: `The Ops policy reserves to ${whom} a restart of a data store that staging didn't show, and this change set makes one:`, lines: restarts });
  const requests = lines(i.requests);
  if (requests.length) why.push({ says: `A raised CPU or memory request needs ${whose} approval, since staging's room says nothing of production's, and this change set makes one:`, lines: requests });
  const rollback = lines(i.rollback);
  if (!why.length && rollback.length) why.push({ says: `The Security standard reserves to ${whom} a rollback that destroys something or carries a Delivery danger, and this one does:`, lines: rollback });
  return why;
}

/** A Delivery's body, its reasons read for the reader where its card has a gate (AFK-14591); as a Mac's one person reads it where it has none. */
function DeliveryCardBody({ input, gateKey }: { input: unknown; gateKey?: string | null }) {
  return gateKey ? <DeliveryCardRead input={input} gateKey={gateKey} /> : <DeliveryCardText input={input} who={YOU_APPROVE} />;
}

function DeliveryCardRead({ input, gateKey }: { input: unknown; gateKey: string }) {
  const { data } = useDetail<ApprovalGate>(gateUrl(gateKey), { pollMs: GATE_POLL_MS });
  const inPane = useContext(InInboxPane);
  return <DeliveryCardText input={input} who={deliveryWhoOf(data)} release={inPane ? releaseWaitOf(data) : null} />;
}

/** The pane's line while the item holds afk's next release (AFK-14846); nothing otherwise. */
function ReleaseWaitLine({ release }: { release: ReleaseWait | null }) {
  return release ? <p className="text-2xs text-muted-foreground break-words">{releaseWaitWords(release)}</p> : null;
}

/** The framed block a card's change set or text sits in. */
const CARD_BLOCK = "rounded border border-border bg-card px-2 py-1.5 font-mono text-xs whitespace-pre-wrap break-words max-h-72 overflow-y-auto";

/** A Delivery's card body: its change set, what watches the place, why it waits on a person, and, in the Inbox's pane, that it holds afk's next release (AFK-14846). */
function DeliveryKindText({ i, who, release }: { i: Record<string, unknown>; who: DeliveryWho; release: ReleaseWait | null }) {
  const why = deliveryWhy(i, who);
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <Badge className="border border-border bg-transparent text-foreground">{cardKind(DELIVERY_TOOL, i)}</Badge>
        <span className="text-2xs text-muted-foreground">{str(i.what)}</span>
      </div>
      <ChangeSetText className={CARD_BLOCK} text={str(i.changeSet)} />
      {pinnedOf(i.pinned) && <p className="text-2xs text-muted-foreground break-words">{pinnedOf(i.pinned)}</p>}
      {Array.isArray(i.watched) && (
        <p className="text-2xs text-muted-foreground break-words">
          {i.watched.length > 0 ? `Watched by: ${i.watched.map(String).join(", ")}` : "Nothing watches this place."}
        </p>
      )}
      <ReleaseWaitLine release={release} />
      {waitingOf(i.waiting).length > 0 && <Unblocks label="Unblocks" needs={waitingOf(i.waiting)} className="pt-1" />}
      {why.map((w) => (
        <Fragment key={w.says}>
          <p className="text-2xs text-muted-foreground break-words">{w.says}</p>
          <ul className="flex flex-col gap-1 text-xs">
            {w.lines.map((l, n) => (
              <li key={n} className="break-words">{l}</li>
            ))}
          </ul>
        </Fragment>
      ))}
      <p className="text-2xs text-muted-foreground">
        {why.length ? "" : `The Ops policy reserves this target to ${who.whom}. `}Yes runs exactly this change set; if the target has moved by then, it is evaluated again instead, and nothing runs.
      </p>
    </div>
  );
}

function DeliveryCardText({ input, who, release = null }: { input: unknown; who: DeliveryWho; release?: ReleaseWait | null }) {
  const i = asRecord(input);
  const block = CARD_BLOCK;
  if (i.kind === "delivery") return <DeliveryKindText i={i} who={who} release={release} />;
  const lines = (v: unknown) => (Array.isArray(v) ? v.map(String).join("\n") : "");
  if (i.kind === "remote") {
    const badge = cardKind(DELIVERY_TOOL, i);
    return (
      <div className="flex flex-col gap-1.5">
        <Badge className="w-fit border border-border bg-transparent text-foreground">{badge}</Badge>
        {i.current != null && <ScrollRegion as="pre" label={`${badge} now`} className={`${block} line-through text-muted-foreground`}>{str(i.current)}</ScrollRegion>}
        {i.proposed != null && <ScrollRegion as="pre" label={`${badge} would be`} className={block}>{str(i.proposed)}</ScrollRegion>}
        <p className="text-2xs text-muted-foreground">
          {i.proposed == null
            ? "Landings stop pushing main anywhere. The checkout's origin is removed."
            : i.pullRequests === true
              ? "Every landing on this repo opens a pull request here from afk's server, and afk merges it under the repo's rules. Nothing changes, the checkout's origin included, until you say yes."
              : `Every landing on this repo pushes main${i.pushBranch != null ? ` to ${str(i.pushBranch)}` : ""} here from afk's server. Nothing changes, the checkout's origin included, until you say yes.`}
        </p>
        {i.optIn != null && (
          <p className="text-2xs text-muted-foreground">
            {asRecord(i.optIn).to
              ? `afk's App lands it at the new name too: its opt-in moves from ${str(asRecord(i.optIn).from)} to ${str(asRecord(i.optIn).to)}, and ${str(asRecord(i.optIn).from)} leaves it.`
              : `${str(asRecord(i.optIn).from)} is no longer opted in to afk's App.`}
          </p>
        )}
      </div>
    );
  }
  if (i.kind === "pull-requests") {
    const badge = cardKind(DELIVERY_TOOL, i);
    return (
      <div className="flex flex-col gap-1.5">
        <Badge className="w-fit border border-border bg-transparent text-foreground">{badge}</Badge>
        {i.current != null && <ScrollRegion as="pre" label={`${badge} now`} className={`${block} line-through text-muted-foreground`}>{str(i.current)}</ScrollRegion>}
        {i.proposed != null && <ScrollRegion as="pre" label={`${badge} would be`} className={block}>{str(i.proposed)}</ScrollRegion>}
        <p className="text-2xs text-muted-foreground">
          {i.proposed == null
            ? "afk pushes each landing to main on GitHub again. If main there has commits afk's main lacks, landings stop until they're brought in."
            : `Each landing opens a pull request on GitHub, and afk merges it ${mergeWhen(typeof i.merge === "string" ? i.merge : null, str(i.method ?? "rebase"))}. afk never pushes main there. afk follows main there, other people's commits included, and lists the commits it didn't land.`}
        </p>
      </div>
    );
  }
  if (i.kind === "push-branch") {
    const badge = cardKind(DELIVERY_TOOL, i);
    return (
      <div className="flex flex-col gap-1.5">
        <Badge className="w-fit border border-border bg-transparent text-foreground">{badge}</Badge>
        {i.current != null && <ScrollRegion as="pre" label={`${badge} now`} className={`${block} line-through text-muted-foreground`}>{str(i.current)}</ScrollRegion>}
        {i.proposed != null && <ScrollRegion as="pre" label={`${badge} would be`} className={block}>{str(i.proposed)}</ScrollRegion>}
        <p className="text-2xs text-muted-foreground">
          {i.proposed == null
            ? "afk pushes each landing to main on the git of record again. If main there has commits afk's main lacks, landings stop until they're brought in."
            : "afk pushes each landing to this branch on the git of record instead of main, and never writes main there. Deliveries are unchanged."}
        </p>
      </div>
    );
  }
  if (i.kind === "release-branch") {
    const badge = cardKind(DELIVERY_TOOL, i);
    return (
      <div className="flex flex-col gap-1.5">
        <Badge className="w-fit border border-border bg-transparent text-foreground">{badge}</Badge>
        {i.current != null && <ScrollRegion as="pre" label={`${badge} now`} className={`${block} line-through text-muted-foreground`}>{str(i.current)}</ScrollRegion>}
        {i.proposed != null && <ScrollRegion as="pre" label={`${badge} would be`} className={block}>{str(i.proposed)}</ScrollRegion>}
        <p className="text-2xs text-muted-foreground">
          {i.proposed == null
            ? "afk's App pushes main itself again, and deliveries no longer wait for a commit to reach the record's main through a reviewed release."
            : "afk's App pushes the line to this branch instead of main, and main moves only by a release pull request someone with write access approves. Deliveries take only what reached main."}
        </p>
      </div>
    );
  }
  if (i.kind === "places") {
    const places = (Array.isArray(i.places) ? i.places : []).map(asRecord);
    return (
      <div className="flex flex-col gap-1.5">
        <Badge className="w-fit border border-border bg-transparent text-foreground">{cardKind(DELIVERY_TOOL, i)}</Badge>
        <ul className="flex flex-col gap-1 text-xs">
          {places.map((p) => (
            <li key={str(p.name)} className="flex flex-col">
              <span className="font-mono">{str(p.name)}</span>
              {p.current != null && <span className="line-through text-muted-foreground">{str(p.current)}</span>}
              <span>{p.proposed == null ? "No place" : str(p.proposed)}</span>
            </li>
          ))}
        </ul>
        <p className="text-2xs text-muted-foreground">
          One Accept writes every place here, or none of them where a target has moved. A place changes nothing a delivery reaches; where a group has a staging place, a chain&rsquo;s first production step must follow a staging step.
        </p>
      </div>
    );
  }
  if (i.kind === "targets") {
    const targets = (Array.isArray(i.targets) ? i.targets : []).map(asRecord);
    return (
      <div className="flex flex-col gap-1.5">
        <Badge className="w-fit border border-border bg-transparent text-foreground">{cardKind(DELIVERY_TOOL, i)}</Badge>
        {targets.map((t) => (
          <div key={str(t.name)} className="flex flex-col gap-1">
            <span className="font-mono text-xs">{str(t.name)}</span>
            {t.current != null && <ScrollRegion as="pre" label={`${str(t.name)} now`} className={`${block} line-through text-muted-foreground`}>{lines(t.current)}</ScrollRegion>}
            {t.proposed == null ? <span className="text-xs">Removed</span> : <ScrollRegion as="pre" label={`${str(t.name)} would be`} className={block}>{lines(t.proposed)}</ScrollRegion>}
          </div>
        ))}
        <p className="text-2xs text-muted-foreground">
          One Accept writes every target here, or none of them where one has moved. A delivery reaches a target only while the accepted Ops policy also lists it with the jobs that may deliver there.
          {targets.some((t) => t.proposed == null) && " A removed target takes no more deliveries, and its past deliveries stay on record."}
        </p>
      </div>
    );
  }
  if (i.kind === "chains") {
    const chains = (Array.isArray(i.chains) ? i.chains : []).map(asRecord);
    return (
      <div className="flex flex-col gap-1.5">
        <Badge className="w-fit border border-border bg-transparent text-foreground">{cardKind(DELIVERY_TOOL, i)}</Badge>
        {chains.map((c) => (
          <div key={str(c.name)} className="flex flex-col gap-1">
            <span className="font-mono text-xs">{str(c.name)}</span>
            {c.current != null && <ScrollRegion as="pre" label={`${str(c.name)} now`} className={`${block} line-through text-muted-foreground`}>{lines(c.current)}</ScrollRegion>}
            {c.proposed == null ? <span className="text-xs">Removed</span> : <ScrollRegion as="pre" label={`${str(c.name)} would be`} className={block}>{lines(c.proposed)}</ScrollRegion>}
          </div>
        ))}
        <p className="text-2xs text-muted-foreground">
          One Accept writes every chain here, or none of them where one has moved. Code refuses a delivery to a step until every gate it lists is met.
          {chains.some((c) => c.proposed != null) && " Accepting makes main’s head today the point a first delivery’s verdicts are counted from."}
          {chains.some((c) => c.proposed == null) && " The removed chains’ targets are judged as targets in no chain are, and their deliveries’ evidence stays on record."}
        </p>
      </div>
    );
  }
  if (i.kind === "chain") {
    const badge = cardKind(DELIVERY_TOOL, i);
    return (
      <div className="flex flex-col gap-1.5">
        <Badge className="w-fit border border-border bg-transparent text-foreground">{badge}</Badge>
        {i.current != null && <ScrollRegion as="pre" label={`${badge} now`} className={`${block} ${i.proposed ? "" : "line-through"} text-muted-foreground`}>{lines(i.current)}</ScrollRegion>}
        {i.proposed != null && <ScrollRegion as="pre" label={`${badge} would be`} className={block}>{lines(i.proposed)}</ScrollRegion>}
        <p className="text-2xs text-muted-foreground">
          {i.proposed == null
            ? "The targets here are judged as targets in no chain are. Their deliveries' evidence stays on record."
            : "Code refuses a delivery to a step until every gate it lists is met. Accepting it makes main's head today the point a first delivery's verdicts are counted from."}
        </p>
      </div>
    );
  }
  const badge = cardKind(DELIVERY_TOOL, i);
  return (
    <div className="flex flex-col gap-1.5">
      <Badge className="w-fit border border-border bg-transparent text-foreground">{badge}</Badge>
      {i.current != null && <ScrollRegion as="pre" label={`${badge} now`} className={`${block} ${i.proposed ? "" : "line-through"} text-muted-foreground`}>{lines(i.current)}</ScrollRegion>}
      {i.proposed != null && <ScrollRegion as="pre" label={`${badge} would be`} className={block}>{lines(i.proposed)}</ScrollRegion>}
      <p className="text-2xs text-muted-foreground">
        {i.proposed == null
          ? "Nothing can be delivered to it any more. Past deliveries stay on record."
          : "A delivery reaches it only while the accepted Ops policy also lists it with the jobs that may deliver there."}
      </p>
    </div>
  );
}

/** A repo's loosened guards (AFK-2003): each as it is and as it would be, and what loosening it does. */
function RepoGuardsBody({ input }: { input: unknown }) {
  const i = asRecord(input);
  const changes = Array.isArray(i.changes) ? i.changes.map(asRecord) : [];
  return (
    <div className="flex flex-col gap-1.5">
      <Badge className="w-fit border border-border bg-transparent text-foreground">{cardKind(REPO_GUARDS_CARD, i)}</Badge>
      <ul className="flex flex-col gap-1">
        {changes.map((c) => (
          <li key={str(c.guard)} className="text-xs">
            <span className="font-mono">{str(c.guard)}</span> {c.current ? "on" : "off"} → {c.proposed ? "on" : "off"}
            <span className="text-muted-foreground"> · {guardEffect(str(c.guard), !!c.proposed, str(c.from))}</span>
          </li>
        ))}
      </ul>
      <p className="text-2xs text-muted-foreground">Nothing in this change is written until you say yes.</p>
    </div>
  );
}

/** A card's body; `gateKey`, an approval card's gate, reads a Delivery's reasons for the reader (AFK-14591). */
export function PermissionBody({ toolName, input, gateKey = null }: { toolName: string; input: unknown; gateKey?: string | null }) {
  const i = asRecord(input);
  if (toolName === OPS_POLICY_TOOL) return <PolicyProposalBody input={input} />;
  if (toolName === DECLARED_TOOL_CARD) return <DeclaredToolCardBody input={input} />;
  if (toolName === DELIVERY_TOOL) return <DeliveryCardBody input={input} gateKey={gateKey} />;
  if (toolName === REPO_GUARDS_CARD) return <RepoGuardsBody input={input} />;
  if (toolName === DRAFTED_TODO_CARD) return <DraftedTodoBody input={input} />;
  if (toolName === UPSTREAM_ISSUE_CARD) return <UpstreamIssueBody input={input} />;
  if (toolName === "Bash") {
    return (
      <div className="flex flex-col gap-1">
        {str(i.description) && <p className="text-xs text-muted-foreground">{str(i.description)}</p>}
        <ScrollRegion as="pre" label="Command" className="rounded border border-border bg-card px-2 py-1.5 font-mono text-xs whitespace-pre-wrap break-words max-h-40 overflow-y-auto">
          {str(i.command)}
        </ScrollRegion>
      </div>
    );
  }
  if (toolName === "Edit") return <EditDiff whole input={input} />;
  if (toolName === "Write") {
    return (
      <ScrollRegion as="pre" label={str(i.file_path) || "Write"} className="rounded border border-border bg-card px-2 py-1.5 font-mono text-xs whitespace-pre-wrap break-words max-h-72 overflow-y-auto">
        {str(i.content)}
      </ScrollRegion>
    );
  }
  if (toolName === "WebFetch") {
    return <p className="font-mono text-xs break-all">{str(i.url)}</p>;
  }
  return (
    <details className="text-xs text-muted-foreground">
      <summary className="cursor-pointer select-none inline-flex items-center gap-1">
        Details <Chevron />
      </summary>
      <ScrollRegion as="pre" label="Details" className="mt-1 rounded border border-border bg-card px-2 py-1.5 font-mono text-2xs whitespace-pre-wrap break-words max-h-40 overflow-y-auto">
        {JSON.stringify(input, null, 2)}
      </ScrollRegion>
    </details>
  );
}

/** What loosening one of a repo's guards does, as its card says it (AFK-2003). */
function guardEffect(guard: string, proposed: boolean, from: string): string {
  switch (guard) {
    case "public":
      return "landings are no longer checked for other clients' names or for secrets";
    case "dco":
      return "landings no longer wait for the owner's DCO sign-off";
    case "lander":
      return "the repo leaves afk's lander, so main can move without the main checks, the secret scan or a Verify";
    case "auto_push":
      return "landed work is pushed at once, without waiting for someone to push it";
    case "toolchain":
      return proposed
        ? `every session's image is built from this repo's devcontainer.json${from ? `, no longer from ${from}'s` : ""}`
        : "sessions run in afk's default image, not this repo's devcontainer.json";
    default:
      return "";
  }
}
