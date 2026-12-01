"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Check, CircleX, Clock, GitBranch, GitPullRequest, LoaderCircle, MessageSquare } from "lucide-react";
import type { LandingGraphStep, LandingView } from "@/lib/domain/chrome-status";
import type { Scope } from "@/lib/scope";
import { isCompactViewport, useCompactViewport, useDetail, useUrlState } from "@/lib/client-data";
import { boxColumns, boxNodes, COLUMN_MOST, type BoxNode } from "@/lib/landing-layout";
import { bandLine, boxWords, endedShort, groupState, headline, outputWords, podNoteAt, shardWords, stateWords } from "@/lib/landing-page-words";
import { minutesWords } from "@/lib/landing-words";
import { journeyWhen } from "@/lib/journey-steps";
import { cn } from "@/lib/utils";
import PageHeader from "./PageHeader";
import { HoldScope } from "./ScopeProvider";
import { ChipIcon } from "./RefChip";
import RefText from "./RefText";
import Loading from "./Loading";
import { ScrollRegion } from "./ScrollRegion";
import { StepBar, StepMark, StepTime, stepTone, useSecondTick } from "./LandingStep";
import LandingList, { MemberRows } from "./LandingList";
import { DrillInRow, useHrefWithout } from "./BackControl";
import { isPullStep, PullLink, pullOutput } from "./PullLanding";
import { pullBand } from "@/lib/pull-landing-words";

/**
 * A landing's own page, `/landings/<id>` (AFK-4952, Part 2 of AFK-4930's
 * plan), as the design's page boards draw it from `lg` up: the header, the
 * summary band, the graph in the top half and the selected step's output in
 * the bottom half. Its address stays after the landing's Do wakes. A landing
 * through a pull request (AFK-10415) draws the rows of its pull request as one,
 * with Push to GitHub, the checks on GitHub, Review, Merge on GitHub and Update
 * afk's main after its own checks (`PullLanding.tsx`).
 *
 * It reads `GET /api/landings/[id]` as Activity's region does (AFK-4953):
 * every 5 s, and once a minute when the page is idle. Only the times tick in
 * between, once a second from each step's start. `?step=` names the step
 * whose output shows, and the read answers that step's; without it the read
 * picks the failed step's, else the running step that started first, else,
 * once landed, the check that ended last.
 *
 * Below `lg` it draws the steps as a list instead (AFK-4953, the design's
 * `phone-landing` board), and a tap on a step opens that step's output as a
 * screen of its own, with Back to the landing (`phone-output`): `?step=`,
 * pushed, so the phone's own Back closes it too. A step with several members
 * lists them first.
 */
export default function LandingPage({ id, scope, todoRef }: { id: string; scope: Scope | null; todoRef: string | null }) {
  const [asked, setAsked] = useUrlState("step", null);
  const endpoint = `/api/landings/${encodeURIComponent(id)}${asked ? `?step=${encodeURIComponent(asked)}` : ""}`;
  const { data, missing, failure } = useDetail<{ landing: LandingView }>(endpoint, { pollMs: 5000 });
  const now = useSecondTick();
  const compact = useCompactViewport();
  const view = data?.landing ?? null;
  // The step the read opened on unasked: once landed, the check that ended last.
  const firstPick = useRef<string | null>(null);
  if (view && !asked && view.output) firstPick.current = view.output.step;

  const repo = view?.repo ?? null;
  // Below `lg` a step's output is a screen you drill into, which Back undoes; at desk it is only a selection.
  const select = (step: string | null) => setAsked(step, isCompactViewport() ? "push" : "replace");
  const header = (
    <PageHeader
      parent={todoRef ? { href: `/todos/${encodeURIComponent(todoRef)}`, label: todoRef } : { href: "/activity", label: "Activity" }}
      title={repo ? `Landing on ${repo}` : "Landing"}
      tab={view ? `Landing on ${view.repo} · ${view.ref}` : "Landing"}
      meta={
        view && (
          <span className="flex min-w-0 items-center gap-2 max-lg:hidden">
            <span className="shrink-0 whitespace-nowrap font-mono text-2xs text-muted-foreground">
              <ChipIcon refId={view.ref} className="ref-icon-inline mr-1.5 [--ref-icon-size:14px]" />
              {view.ref}
            </span>
            {view.title && <span className="min-w-0 truncate text-sm text-muted-foreground">{view.title}</span>}
          </span>
        )
      }
    />
  );

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      {scope && <HoldScope scope={scope} />}
      {/* Below `lg` a step's output screen has its own back row, to the landing: the header would be a second title above it. */}
      <div className={asked ? "max-lg:hidden" : undefined}>{header}</div>
      {!view ? (
        <div className="px-4 pt-4 lg:px-7">{missing ? <p className="text-sm text-muted-foreground">No landing has this address.</p> : <Loading failure={failure} />}</div>
      ) : (
        <LandingBody view={view} now={now} asked={asked} onSelect={select} onBack={() => select(null)} firstPick={firstPick.current} compact={compact} />
      )}
    </div>
  );
}

/** The page under its header, apart from its read, so a test draws each state from a view. */
export function LandingBody({
  view,
  now,
  asked,
  onSelect,
  onBack = () => {},
  firstPick = null,
  compact = false,
}: {
  view: LandingView;
  now: number;
  asked: string | null;
  onSelect: (step: string) => void;
  /** Below `lg`, from a step's output screen back to the landing's list. */
  onBack?: () => void;
  /** The step the read opened on unasked, which a landed page names as the last check to end. */
  firstPick?: string | null;
  /** Below `lg`: the list, and a step's output as a screen of its own, in place of the graph. */
  compact?: boolean;
}) {
  const selected =
    (asked && view.steps.some((s) => s.id === asked) ? asked : null) ??
    view.output?.step ??
    view.steps.find((s) => s.state === "failed")?.id ??
    view.steps.find((s) => s.state === "running")?.id ??
    null;
  const lastToEnd = (view.state === "landed" || view.state === "nothing") && selected !== null && selected === firstPick;
  if (!compact) {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <Band view={view} now={now} />
        <ScrollRegion label="Steps" className="min-h-0 flex-1 overflow-auto border-b border-border">
          <Graph view={view} now={now} selected={selected} onSelect={onSelect} />
        </ScrollRegion>
        <StepOutput view={view} now={now} selected={selected} lastToEnd={lastToEnd} />
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      {asked ? (
        <OutputScreen view={view} now={now} selected={selected} lastToEnd={lastToEnd} onSelect={onSelect} onBack={onBack} />
      ) : (
        <>
          <Band view={view} now={now} />
          <LandingList steps={view.steps} now={now} selected={selected} onSelect={onSelect} onGroup={(row) => onSelect(firstMember(row.steps))} className="px-2 py-3" />
          {view.state === "queued" && !view.steps.some((s) => s.stage === "checks") && (
            <p className="px-4 pb-4 text-sm text-muted-foreground">Checks show here once the landing starts.</p>
          )}
        </>
      )}
    </div>
  );
}

/** The member a group opens on: the failed one, else the running one that started first, else the first. */
export function firstMember(members: LandingGraphStep[]): string {
  const running = members.filter((s) => s.state === "running").sort((a, b) => Date.parse(a.startedAt ?? "") - Date.parse(b.startedAt ?? ""));
  return (members.find((s) => s.state === "failed") ?? running[0] ?? members[0]).id;
}

/** A group's name as its output screen heads it: *Every landing*, a pull request's two (AFK-10415), or a sharded check's. */
function groupLabel(group: string | null): string {
  if (group === "every") return "Every landing";
  if (group === "review") return "Review";
  if (group === "github") return "Checks on GitHub";
  return group?.slice("check:".length) ?? "";
}

/**
 * Below `lg`, a step's output as a screen of its own (the design's
 * `phone-output`): Back to the landing, the step's name and state, and its
 * output. A step with several members, a sharded check or *Every landing*,
 * is named by its group and lists its members first, and a tap on one shows
 * that member's output.
 */
function OutputScreen({
  view,
  now,
  selected,
  lastToEnd,
  onSelect,
  onBack,
}: {
  view: LandingView;
  now: number;
  selected: string | null;
  lastToEnd: boolean;
  onSelect: (step: string) => void;
  onBack: () => void;
}) {
  const listHref = useHrefWithout("step");
  const step = view.steps.find((s) => s.id === selected) ?? null;
  const members = step?.group ? view.steps.filter((s) => s.group === step.group) : [];
  const label = groupLabel(step?.group ?? null);
  // A pull request's checks on GitHub and Review have a step of their own, whose words stand for the group (AFK-10415).
  const head = step?.group ? view.steps.find((s) => s.id === step.group) : undefined;
  return (
    <>
      <DrillInRow label={`Landing on ${view.repo}`} href={listHref} onUp={onBack} />
      {step && members.length > 0 && (
        <section aria-label={label} className="shrink-0 border-b border-border px-2 pt-3 pb-2">
          <h2 className="flex items-center gap-2 px-2 font-semibold">
            <StepMark state={head?.state ?? groupState(members)} className="size-4" />
            {label}
          </h2>
          <p className="mt-0.5 mb-2 px-2 text-sm">{head ? stateWords(head) : `${shardWords(members)} · ${outputWords(step, now, lastToEnd)}`}</p>
          <MemberRows label={label} members={members} now={now} selected={selected} onSelect={onSelect} />
        </section>
      )}
      <StepOutput view={view} now={now} selected={selected} lastToEnd={lastToEnd} />
    </>
  );
}

/** The band's mark for a pull request's state (AFK-10415): waiting on GitHub, under way, merged, back with the Do, or failed. */
function pullMark(tone: "wait" | "running" | "done" | "back" | "failed") {
  if (tone === "wait") return <Clock aria-hidden className="size-4 shrink-0 text-muted-foreground" />;
  if (tone === "running") return <LoaderCircle aria-hidden className="size-4 shrink-0 text-primary" />;
  if (tone === "done") return <Check aria-hidden className="size-4 shrink-0 text-success" />;
  if (tone === "back") return <MessageSquare aria-hidden className="size-4 shrink-0 text-warning" />;
  return <CircleX aria-hidden className="size-4 shrink-0 text-destructive" />;
}

function Band({ view, now }: { view: LandingView; now: number }) {
  const when = (iso: string) => journeyWhen(iso, now);
  // A landing through a pull request says where GitHub has got to, once afk has pushed (AFK-10415).
  const pulled = view.pull ? pullBand(view, view.pull, now, when) : null;
  const icon = pulled ? (
    pullMark(pulled.tone)
  ) : view.state === "queued" ? (
    <Clock aria-hidden className="size-4 shrink-0 text-muted-foreground" />
  ) : view.state === "running" ? (
    <LoaderCircle aria-hidden className="size-4 shrink-0 text-primary" />
  ) : view.state === "landed" || view.state === "nothing" ? (
    <Check aria-hidden className="size-4 shrink-0 text-success" />
  ) : (
    <CircleX aria-hidden className="size-4 shrink-0 text-destructive" />
  );
  const updating = view.pull?.updating ? `Bringing pull request #${view.pull.number} up to date: ${view.pull.updating}` : null;
  const line = pulled ? pulled.line : [updating, bandLine(view, now, when)].filter(Boolean).join(" · ");
  const ahead = view.queue?.ahead ?? [];
  const facts = [
    view.headSha.slice(0, 7),
    // A push still on the lander is the pull request's next.
    view.pull ? `push ${pulled ? view.pull.push : view.pull.push + 1}` : null,
    pulled ? null : view.state === "queued" ? `asked ${minutesWords(now - Date.parse(view.createdAt))} ago` : view.startedAt ? `started ${when(view.startedAt)}` : null,
    view.verifyRound !== null ? `Verify passed, round ${view.verifyRound}` : null,
  ].filter(Boolean);
  return (
    <section aria-label="Summary" className="shrink-0 border-b border-border px-4 py-3 lg:px-4">
      <h2 className="flex items-center gap-2 font-semibold">
        {icon}
        {pulled ? pulled.headline : headline(view, now)}
      </h2>
      {(line || ahead.length > 0) && (
        <p className="mt-0.5 text-sm">
          {line}
          {ahead.length > 0 && (
            <>
              {line ? " · " : ""}
              <RefText text={`${ahead[0].ref} is ${ahead[0].state === "running" ? "landing" : "next"}${ahead.length > 1 ? `, then ${ahead.slice(1).map((a) => a.ref).join(", then ")}` : ""}`} />
            </>
          )}
        </p>
      )}
      <p className="mt-1 flex flex-wrap items-center gap-x-1.5 font-mono text-2xs text-muted-foreground">
        <GitBranch aria-hidden className="size-3 shrink-0" />
        <span className="break-all">{view.branch}</span>
        {facts.map((f) => (
          <span key={f!}>· {f}</span>
        ))}
        {view.pull && (
          <span className="font-sans">
            · <PullLink pull={view.pull} />
          </span>
        )}
      </p>
    </section>
  );
}

/** A wire between two stages: shorter on a pull request's page, which has three more stages to fit beside the sidebar at 1440 px (AFK-10415). */
const Wire = ({ tight = false }: { tight?: boolean }) => <span aria-hidden className={cn("h-px shrink-0 bg-muted-foreground/40", tight ? "w-3" : "w-4")} />;

const STEP_BOX = "relative flex shrink-0 flex-col justify-center rounded-md border px-2 py-1.5 text-left text-xs max-lg:min-h-11";

/** A step's box frame by its state: dashed and muted where it hasn't run, red where it failed. */
function frame(state: LandingGraphStep["state"], selected: boolean, pressable = true): string {
  const edge =
    state === "pending" || state === "room" || state === "need" || state === "not_run"
      ? "border-dashed border-border"
      : state === "commented"
        ? "border-warning/60 bg-card"
      : state === "failed"
        ? "border-destructive/60 bg-card"
        : state === "running"
          ? "border-primary/40 bg-primary-soft"
          : "border-border bg-card";
  return cn(edge, selected && "outline-2 outline-primary", pressable && "hover:border-primary/60 focus-visible:outline-3 focus-visible:outline-ring/50");
}

function Graph({ view, now, selected, onSelect }: { view: LandingView; now: number; selected: string | null; onSelect: (id: string) => void }) {
  const rebase = view.steps.find((s) => s.stage === "rebase");
  const every = view.steps.filter((s) => s.stage === "every");
  const main = view.steps.filter((s) => s.stage === "main");
  const nodes = boxNodes(view.steps);
  const tight = view.steps.some((s) => s.id === "github");
  const button = (s: LandingGraphStep) => <StepButton key={s.id} step={s} now={now} selected={selected === s.id} onSelect={onSelect} tight={tight} />;
  // A pull request's columns after main's step (AFK-10415): the checks on GitHub, Review, then the merge and afk's main.
  const github = view.steps.find((s) => s.id === "github");
  const review = view.steps.find((s) => s.id === "review");
  const after = view.steps.filter((s) => s.stage === "after");
  // A repo that declares no checks of its own draws no box for them on a pull request's page, as the design's boards don't.
  const repoBox = !github || nodes.length > 0;
  return (
    <div className={cn("flex w-max min-w-full items-center py-6", tight ? "px-3" : "px-4")}>
      {rebase && button(rebase)}
      <Wire tight={tight} />
      <Group label="Every landing" steps={every} now={now} selected={selected} onSelect={onSelect} wide />
      {repoBox && (
        <>
          <Wire tight={tight} />
          <Box view={view} nodes={nodes} now={now} selected={selected} onSelect={onSelect} />
        </>
      )}
      {main.map((s) => (
        <span key={s.id} className="flex items-center">
          <Wire tight={tight} />
          {button(s)}
        </span>
      ))}
      {github && (
        <>
          <Wire tight={tight} />
          <GitHubBox head={github} checks={view.steps.filter((s) => s.group === "github")} now={now} selected={selected} onSelect={onSelect} />
        </>
      )}
      {review && (
        <>
          <Wire tight={tight} />
          <ReviewGroup head={review} members={view.steps.filter((s) => s.group === "review")} now={now} selected={selected} onSelect={onSelect} />
        </>
      )}
      {after.map((s) => (
        <span key={s.id} className="flex items-center">
          <Wire tight={tight} />
          {button(s)}
        </span>
      ))}
    </div>
  );
}

/** The checks on GitHub (AFK-10415): a dashed box captioned so, since a page can hold two boxes of checks, five to a column. */
function GitHubBox({ head, checks, now, selected, onSelect }: { head: LandingGraphStep; checks: LandingGraphStep[]; now: number; selected: string | null; onSelect: (id: string) => void }) {
  const columns = Array.from({ length: Math.ceil(checks.length / COLUMN_MOST) }, (_, i) => checks.slice(i * COLUMN_MOST, (i + 1) * COLUMN_MOST));
  return (
    <div role="group" aria-label="Checks on GitHub" className="relative flex shrink-0 gap-5 rounded-lg border border-dashed border-border p-3 pt-5">
      <button
        type="button"
        aria-pressed={selected === head.id}
        onClick={() => onSelect(head.id)}
        className={cn("absolute -top-2.5 left-3 flex items-center gap-1 bg-background px-1 text-2xs text-muted-foreground hover:text-foreground max-lg:min-h-11", selected === head.id && "text-foreground outline-1 outline-primary", "focus-visible:outline-3 focus-visible:outline-ring/50")}
      >
        <GitPullRequest aria-hidden className="size-3" />
        Checks on GitHub
      </button>
      {checks.length === 0 ? (
        <p className="w-38 text-center text-sm text-muted-foreground">{head.state === "not_run" ? "None ran on GitHub." : "Checks show here once GitHub reports them."}</p>
      ) : (
        columns.map((col, i) => (
          <div key={i} className="flex flex-col justify-center gap-2">
            {col.map((s) => (
              <StepButton key={s.id} step={s} now={now} selected={selected === s.id} onSelect={onSelect} />
            ))}
          </div>
        ))
      )}
    </div>
  );
}

/** Review (AFK-10415): its own row, saying the approvals it has or needs, then a row for each review, comment and the approvals it waits for. */
function ReviewGroup({ head, members, now, selected, onSelect }: { head: LandingGraphStep; members: LandingGraphStep[]; now: number; selected: string | null; onSelect: (id: string) => void }) {
  const row = (s: LandingGraphStep, first: boolean) => (
    <button
      type="button"
      data-node={s.id}
      aria-pressed={selected === s.id}
      onClick={() => onSelect(s.id)}
      className={cn(
        "relative flex w-full items-center gap-1.5 rounded px-1 py-0.5 text-left max-lg:min-h-11 lg:min-h-6",
        first ? "text-xs font-medium" : "text-2xs",
        selected === s.id ? "outline-1 outline-primary" : "hover:bg-primary-soft",
        "focus-visible:outline-3 focus-visible:outline-ring/50",
      )}
    >
      <StepMark state={s.state} className={first ? undefined : "size-3"} />
      {/* The reviewer's name keeps its room first, and the verdict gives way. */}
      <span className={cn("max-w-24 shrink-0 truncate", stepTone(s.state))}>{s.label}</span>
      {s.detail && <span className="ml-auto min-w-0 truncate text-2xs font-normal text-muted-foreground">{s.detail}</span>}
      {!first && <StepTime step={s} now={now} />}
    </button>
  );
  return (
    <div data-node="review" className={cn("flex w-48 shrink-0 flex-col rounded-md border px-2 py-1.5", frame(head.state, false, false))}>
      {row(head, true)}
      {members.length > 0 && (
        <ul className="mt-1 flex flex-col gap-0.5">
          {members.map((s) => (
            <li key={s.id}>{row(s, false)}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

function StepButton({ step, now, selected, onSelect, tight = false }: { step: LandingGraphStep; now: number; selected: boolean; onSelect: (id: string) => void; tight?: boolean }) {
  const words = boxWords(step);
  return (
    <button
      type="button"
      data-node={step.id}
      aria-pressed={selected}
      onClick={() => onSelect(step.id)}
      // A check is 152px; a lander step keeps its words whole, as "Push to the git of record".
      // A lander step keeps its words whole; on a pull request's page it takes only their width (AFK-10415).
      className={cn(STEP_BOX, step.stage === "checks" || step.stage === "github" ? "w-38" : tight ? "min-w-28" : "min-w-38", frame(step.state, selected))}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <StepMark state={step.state} />
        <span className={cn("min-w-0 truncate", stepTone(step.state))}>{step.label}</span>
      </span>
      {(words || step.ms !== null || step.state === "running" || step.state === "room") && (
        <span className="mt-0.5 flex items-baseline gap-2 pl-5">
          <span className="min-w-0 flex-1 truncate text-2xs text-muted-foreground">{words}</span>
          <StepTime step={step} now={now} />
        </span>
      )}
      <StepBar step={step} now={now} className="absolute inset-x-0 bottom-0" />
    </button>
  );
}

/**
 * A step that folds others: *Every landing*, or a sharded check with a row
 * for each shard ("1 of 4"). Each member is a button of its own. Either
 * takes 192 px (`w-48`), so `code-health`, *Every landing*'s longest name,
 * reads whole beside its bar and its time (AFK-10365).
 */
function Group({
  label,
  steps,
  now,
  selected,
  onSelect,
  shards = false,
  wide = false,
  nodeId,
}: {
  label: string;
  steps: LandingGraphStep[];
  now: number;
  selected: string | null;
  onSelect: (id: string) => void;
  shards?: boolean;
  wide?: boolean;
  nodeId?: string;
}) {
  const state = groupState(steps);
  return (
    <div data-node={nodeId} className={cn("flex shrink-0 flex-col rounded-md border px-2 py-1.5 text-xs", shards || wide ? "w-48" : "w-38", frame(state, false, false))}>
      <p className="flex min-w-0 items-center gap-1.5">
        <StepMark state={state} />
        <span className={cn("min-w-0 flex-1 truncate font-medium", stepTone(state))}>{label}</span>
        {shards && <span className="shrink-0 text-2xs text-muted-foreground">{shardWords(steps)}</span>}
      </p>
      <ul className="mt-1 flex flex-col gap-0.5">
        {steps.map((s) => (
          <li key={s.id}>
            <button
              type="button"
              data-node={s.id}
              aria-pressed={selected === s.id}
              onClick={() => onSelect(s.id)}
              className={cn(
                "relative flex w-full items-center gap-1.5 rounded px-1 py-0.5 text-left text-2xs max-lg:min-h-11 lg:min-h-6",
                selected === s.id ? "outline-1 outline-primary" : "hover:bg-primary-soft",
                "focus-visible:outline-3 focus-visible:outline-ring/50",
              )}
            >
              <StepMark state={s.state} className="size-3" />
              <span className={cn("min-w-0 flex-1 truncate", stepTone(s.state))}>
                {shards && s.label.startsWith(`${label} `) ? s.label.slice(label.length + 1) : s.label}
              </span>
              {s.state === "room" && <span className="shrink-0 text-muted-foreground">waiting for room</span>}
              <StepBar step={s} now={now} className="w-8" />
              <StepTime step={s} now={now} />
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The dashed box of the repo's checks, its columns set by needs, with a wire for each need. */
function Box({ view, nodes, now, selected, onSelect }: { view: LandingView; nodes: BoxNode[]; now: number; selected: string | null; onSelect: (id: string) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const columns = boxColumns(nodes);
  const edges = nodes.flatMap((n) => n.needs.map((from) => [from, n.id] as const));
  const paths = useWires(box, edges, `${view.steps.length}:${columns.map((c) => c.length).join(",")}`);
  if (nodes.length === 0) {
    return (
      <div className="flex w-56 shrink-0 items-center justify-center self-stretch rounded-lg border border-dashed border-border p-4 text-center text-sm text-muted-foreground">
        {view.state === "queued" ? "Checks show here once the landing starts." : "None of the repo's checks ran."}
      </div>
    );
  }
  return (
    <div ref={box} className="relative flex shrink-0 gap-5 rounded-lg border border-dashed border-border p-3">
      <svg aria-hidden className="pointer-events-none absolute inset-0 size-full overflow-visible">
        {paths.map((d, i) => (
          <path key={i} d={d} fill="none" className="stroke-muted-foreground/40" strokeWidth={1} />
        ))}
      </svg>
      {columns.map((col, i) => (
        <div key={i} className="relative flex flex-col justify-center gap-2">
          {col.map((n) =>
            n.steps.length === 1 && !n.steps[0].group ? (
              <StepButton key={n.id} step={n.steps[0]} now={now} selected={selected === n.id} onSelect={onSelect} />
            ) : (
              <Group key={n.id} nodeId={n.id} label={n.label} steps={n.steps} now={now} selected={selected} onSelect={onSelect} shards />
            ),
          )}
        </div>
      ))}
    </div>
  );
}

/** Each need's wire inside the box: from the right of what is needed to the left of what needs it, as elbows. */
function useWires(box: RefObject<HTMLDivElement | null>, edges: readonly (readonly [string, string])[], shape: string): string[] {
  const [paths, setPaths] = useState<string[]>([]);
  const key = `${shape}|${edges.map((e) => e.join(">")).join(",")}`;
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const draw = () => {
      const at = el.getBoundingClientRect();
      const rect = (id: string) => el.querySelector<HTMLElement>(`[data-node="${CSS.escape(id)}"]`)?.getBoundingClientRect() ?? null;
      const next = edges.flatMap(([from, to]) => {
        const a = rect(from);
        const b = rect(to);
        if (!a || !b) return [];
        const x1 = a.right - at.left;
        const y1 = a.top + a.height / 2 - at.top;
        const x2 = b.left - at.left;
        const y2 = b.top + b.height / 2 - at.top;
        const xm = x1 + (x2 - x1) / 2;
        return [`M${x1} ${y1}H${xm}V${y2}H${x2}`];
      });
      setPaths((p) => (p.join() === next.join() ? p : next));
    };
    draw();
    if (typeof ResizeObserver !== "function") return;
    const sized = new ResizeObserver(draw);
    sized.observe(el);
    return () => sized.disconnect();
  }, [key]);
  return edges.length === 0 ? [] : paths;
}

/**
 * The selected step's output: its name and state, then its kept tail,
 * following its newest lines unless scrolled up. Under the graph on the
 * page; under the list in Activity's region (`boxed`), and on a phone's
 * output screen (AFK-4953).
 */
export function StepOutput({
  view,
  now,
  selected,
  lastToEnd,
  boxed = false,
  className,
}: {
  view: LandingView;
  now: number;
  selected: string | null;
  lastToEnd: boolean;
  /** In a bordered box of its own, its text at most 18rem tall: Activity's region. */
  boxed?: boolean;
  className?: string;
}) {
  const id = useId();
  const step = selected ? (view.steps.find((s) => s.id === selected) ?? null) : null;
  const isCheck = step !== null && (step.stage === "every" || step.stage === "checks");
  const output = view.output && view.output.step === selected ? view.output : null;
  let body: ReactNode;
  let head: ReactNode;
  if (view.state === "queued") {
    head = <span className="font-mono font-semibold">Output</span>;
    body = <p className="text-sm text-muted-foreground">Each step&apos;s output shows here once the step starts.</p>;
  } else if (!step) {
    head = <span className="font-mono font-semibold">{headline(view, now)}</span>;
    body = view.error ? <Log text={view.error} labelledBy={id} /> : <p className="text-sm text-muted-foreground">Choose a step to see its output.</p>;
  } else {
    head = (
      <>
        <span className="font-mono font-semibold">{step.label}</span>
        <span className="text-muted-foreground">{outputWords(step, now, lastToEnd)}</span>
      </>
    );
    if (isPullStep(step)) ({ head, body } = pullOutput(view, step, now));
    else if (step.id === "rebase" && view.conflict) body = <Conflict conflict={view.conflict} />;
    else if (!isCheck) body = step.state === "failed" && view.error ? <Log text={view.error} labelledBy={id} boxed={boxed} /> : null;
    else if (view.output?.step !== selected) body = <Loading />;
    // What its pod does until its command prints counts up as the page ticks (AFK-5810).
    else if (output?.text) body = <Log text={podNoteAt(output.text, output.live ? now : null)} labelledBy={id} follow={output.live} boxed={boxed} />;
    else if (step.state === "failed" && endedShort(view.state) && view.error) body = <Log text={view.error} labelledBy={id} boxed={boxed} />;
    else body = null;
  }
  return (
    <section aria-labelledby={id} className={cn("flex min-h-0 flex-col", boxed ? "rounded-md border border-border" : "lg:flex-1", className)}>
      <h2 id={id} className={cn("flex shrink-0 flex-wrap items-baseline gap-x-2 border-b border-border py-2.5 text-xs", boxed ? "px-3" : "px-4")}>
        {head}
      </h2>
      {body && <div className={cn("flex min-h-0 flex-1 flex-col py-3", boxed ? "px-3" : "px-4")}>{body}</div>}
    </section>
  );
}

/** A step's text, following its newest lines while it runs unless you have scrolled up to read. */
function Log({ text, labelledBy, follow = false, boxed = false }: { text: string; labelledBy: string; follow?: boolean; boxed?: boolean }) {
  const box = useRef<HTMLElement | null>(null);
  const pinned = useRef(true);
  useEffect(() => {
    const el = box.current;
    if (el && follow && pinned.current) el.scrollTop = el.scrollHeight;
  }, [text, follow]);
  return (
    <ScrollRegion
      as="pre"
      ref={box}
      labelledBy={labelledBy}
      onScroll={(e) => {
        const el = e.currentTarget;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
      }}
      className={cn("min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words font-mono text-2xs", boxed ? "max-h-72" : "max-lg:max-h-[60vh]")}
    >
      {text}
    </ScrollRegion>
  );
}

/** A Rebase that conflicted: the files, and the commits on main they met, as Activity's pane listed them. */
function Conflict({ conflict }: { conflict: NonNullable<LandingView["conflict"]> }) {
  return (
    <div className="text-xs">
      <p className="mb-1 text-2xs uppercase tracking-wide text-muted-foreground">Conflicting files</p>
      <ul className="space-y-0.5 font-mono text-2xs">
        {conflict.files.map((f) => (
          <li key={f} className="break-all">
            {f}
          </li>
        ))}
      </ul>
      {conflict.met.length > 0 && (
        <>
          <p className="mt-3 mb-1 text-2xs uppercase tracking-wide text-muted-foreground">The commits on main they met</p>
          <ul className="space-y-0.5">
            {conflict.met.map((m) => (
              <li key={m.sha}>
                <span className="font-mono text-2xs text-muted-foreground" title={m.sha}>
                  {m.sha.slice(0, 7)}
                </span>{" "}
                {m.subject}
                {m.todo && (
                  <span className="text-muted-foreground">
                    {" "}
                    · <RefText text={m.todo} />
                  </span>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
