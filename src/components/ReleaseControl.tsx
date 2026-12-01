"use client";

import { useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import {
  ArrowRight,
  Check,
  Circle,
  Clock,
  LoaderCircle,
  RefreshCw,
  TriangleAlert,
  X,
} from "lucide-react";
import { LEFT_TO_RANGE, type HubReleaseView, type ReleaseChrome, type ReleaseSummary } from "@/lib/domain/chrome-status";
import { type GateState } from "@/lib/domain/delivery-chains";
import { ROLE_LABEL } from "@/lib/domain/jobs";
import { type InstallWaits, type ReleaseEvidence, type ReleaseGate } from "@/lib/domain/releases";
import { stagingStepLine } from "@/lib/staging-words";
import { isReleaseVersion } from "@/lib/release-state";
import { useDetail } from "@/lib/client-data";
import { Button } from "@/components/ui/button";
import { useSidebarShut } from "@/components/ui/sidebar";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { relativeTime } from "./relative-time";
import { useAppStatus, useStatusRefresh } from "./StatusProvider";
import { useStatusFailure } from "./useStatusFailure";
import { useYou } from "./you-context";
import { ChangeSetText } from "./ChangeSetText";
import { Unblocks } from "./Unblocks";
import RefText, { RefPill } from "./RefText";
import { ScrollRegion } from "./ScrollRegion";
import { holdLine } from "@/lib/release-hold-words";
import { GateOverride } from "./PlaceControls";
import { useWrite } from "./useWrite";
import PressRefusal from "./PressRefusal";
import Loading, { ReadFailed } from "./Loading";
import ReadingWords, { useReadAgainAt } from "./ReadingWords";
import { aheadWords, localMoments } from "@/lib/moment-words";

/* ---------------------------------------------------------------------------
 * afk's own version, and installing the next one (AFK-159).
 *
 * The version string has always sat in the chrome — the status bar from `lg`,
 * the sidebar footer between `md` and `lg`. It is now also the way in to the
 * release: a dot when main has moved on, a spinner while a release installs, a
 * red dot when one did not land, and a tap opens what is behind it. A phone,
 * which shows no version at all, gets the dot on its Settings tab and the same
 * panel as a card at the top of Settings.
 *
 * One panel, two framings. In a popover its rows carry their own padding and
 * its sections are ruled strips, the anatomy `SessionsBell` set; inside a
 * Settings card the card already frames it. Everything else — what each phase
 * says — is written once, here.
 *
 * The facts are the server's (`release-train.ts` decides them on a hub) and ride the
 * `/api/status` poll. Sessions are not among them: since AFK-658 they carry on
 * through an install, so the panel neither lists them nor asks.
 * ------------------------------------------------------------------------- */

const BAKED = process.env.NEXT_PUBLIC_AFK_VERSION;

type Framing = "popover" | "card";

/** What the chrome draws of the release, off the status poll (AFK-3924). */
export function useRelease(): ReleaseChrome | null {
  return useAppStatus()?.release ?? null;
}

/**
 * `/api/release`'s own answer: the whole summary, its commits and a hub's
 * view (AFK-3924), Install now's approvals so far (AFK-1041) and its
 * evidence (AFK-1143).
 */
function useReleaseDetail() {
  return useDetail<{ release?: ReleaseSummary | null; gate: GateState | null; evidence?: ReleaseEvidence | null } & Partial<InstallWaits>>("/api/release");
}

/**
 * A commit as a person reads it (AFK-1991): git's seven characters, as
 * Releases and a journey show it, whatever length the build or the record
 * wrote. Anything that isn't a sha, a dev server's "dev", stays whole.
 */
function shortSha<T extends string | null | undefined>(version: T): T {
  return (isReleaseVersion(version) ? version.slice(0, 7) : version) as T;
}

/** The dot a version wears, or null when there is nothing to look at. */
export function releaseDot(release: ReleaseChrome | null): string | null {
  if (!release) return null;
  if (release.phase === "failed") return "bg-destructive";
  if (release.phase === "available" || release.phase === "installing") return "bg-primary";
  return null;
}

const TAG_WORDS: Record<ReleaseSummary["phase"], string | null> = {
  current: null,
  available: "Newer build",
  installing: "Installing",
  failed: "Didn’t install",
};

/**
 * What the dot says to a screen reader, in the words a sighted person reads
 * off its colour (AFK-2074): every dot `releaseDot` colours is named here.
 */
export function releaseDotName(release: ReleaseChrome | null): string | null {
  if (!release || !releaseDot(release)) return null;
  return TAG_WORDS[release.phase];
}

function describe(release: ReleaseChrome): string {
  switch (release.phase) {
    case "current":
      return `${shortSha(release.running)}, up to date with main`;
    case "available":
      return `${shortSha(release.running)}; ${shortSha(release.main)} is on main`;
    case "installing":
      return `installing ${shortSha(release.install?.target) ?? "main"}`;
    case "failed":
      return `${shortSha(release.failure?.target) ?? "main"} didn’t install`;
  }
}

function VersionLabel({ release }: { release: ReleaseChrome }) {
  if (release.phase === "installing" && release.install) {
    return (
      <>
        <LoaderCircle className="size-3 animate-spin text-primary" />
        <span>
          installing <span className="font-mono">{shortSha(release.install.target)}</span>
        </span>
      </>
    );
  }
  const dot = releaseDot(release);
  return (
    <>
      {dot && <span className={`size-2 shrink-0 rounded-full ${dot}`} />}
      <span className="font-mono">{shortSha(release.running)}</span>
    </>
  );
}

/**
 * A Popover rather than a DropdownMenu, for `SessionsBell`'s reason: the
 * panel is a container — session rows that are links, a log, a confirmation —
 * not a list of actions. Open only on the page it was opened on, so
 * following any link inside closes it: a commit's pill, the proof line's, or
 * the link on a pill's card. A pill's first tap on touch only opens its card,
 * and leaves it open (AFK-2751).
 */
function VersionPopover({
  release,
  side,
  align,
  className,
  inSidebar = false,
  children,
}: {
  release: ReleaseChrome;
  side: "top" | "bottom";
  align: "start" | "end";
  className: string;
  inSidebar?: boolean;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const [openOn, setOpenOn] = useState<string | null>(null);
  useSidebarShut(() => setOpenOn(null), inSidebar);
  // Forgotten once the page changes, so coming back doesn't reopen it.
  if (openOn !== null && openOn !== pathname) setOpenOn(null);
  return (
    <Popover open={openOn === pathname} onOpenChange={(next) => setOpenOn(next ? pathname : null)}>
      <PopoverTrigger
        render={<Button variant="ghost" title={describe(release)} className={className} />}
      >
        {children}
      </PopoverTrigger>
      <PopoverContent
        side={side}
        align={align}
        className="flex max-h-(--available-height) w-[min(21rem,var(--available-width))] flex-col gap-0 overflow-hidden p-0"
      >
        <div className="shrink-0 border-b border-border px-3 py-2 text-2xs uppercase tracking-wide text-muted-foreground">
          Version
        </div>
        {/* No taller than the room beside its trigger (AFK-5884): its tallest state ran past a short window from the sidebar, so the body scrolls. */}
        <ScrollRegion label="Version" className="min-h-0 overflow-y-auto">
          <ReleasePanel framing="popover" />
        </ScrollRegion>
      </PopoverContent>
    </Popover>
  );
}

/** The status bar's version, from `lg` up. A dev server keeps the plain string. */
export function StatusBarVersion() {
  const release = useRelease();
  if (!release) {
    return (
      <span
        className="flex items-center px-2 font-mono text-muted-foreground"
        title="the build this client is running"
      >
        {shortSha(BAKED)}
      </span>
    );
  }
  return (
    <VersionPopover
      release={release}
      side="top"
      align="end"
      className="h-full gap-2 rounded px-2 text-xs font-normal text-muted-foreground lg:h-full data-popup-open:bg-primary-soft data-popup-open:text-foreground"
    >
      <VersionLabel release={release} />
    </VersionPopover>
  );
}

const SIDEBAR_WORDS: Record<ReleaseSummary["phase"], string | null> = {
  current: null,
  available: "newer build",
  installing: null,
  failed: "didn’t install",
};

/** The sidebar footer's version, between `md` and `lg` — a 44pt row there, like every control. */
export function SidebarVersion({ className = "" }: { className?: string }) {
  const release = useRelease();
  if (!release) {
    return (
      <span
        className={`px-2 text-3xs leading-none text-muted-foreground font-mono ${className}`}
        title="build version"
      >
        {shortSha(BAKED)}
      </span>
    );
  }
  const tone =
    release.phase === "current"
      ? "text-muted-foreground"
      : release.phase === "failed"
        ? "text-destructive"
        : "text-primary";
  const words = SIDEBAR_WORDS[release.phase];
  return (
    <VersionPopover
      release={release}
      side="top"
      align="start"
      inSidebar
      className={`w-full justify-start gap-2 px-2 text-3xs font-normal ${tone} data-popup-open:bg-primary-soft ${className}`}
    >
      <VersionLabel release={release} />
      {words && <span className="ml-auto text-muted-foreground">{words}</span>}
    </VersionPopover>
  );
}

/** What a Settings card heads the panel with: the phase, when it is not up to date. */
export function ReleasePhaseTag({ release }: { release: ReleaseChrome }) {
  const dot = releaseDot(release);
  const words = TAG_WORDS[release.phase];
  if (!dot || !words) return null;
  return (
    <span
      className={`flex items-center gap-1.5 text-2xs ${
        release.phase === "failed" ? "text-destructive" : "text-primary"
      }`}
    >
      <span className={`size-2 rounded-full ${dot}`} />
      {words}
    </span>
  );
}

/**
 * The panel behind the version: the whole summary, read off `/api/release`
 * once it is open (AFK-3924), since the chrome's poll carries only what the
 * chrome draws. Until that answers it says it is reading, rather than guess
 * at the panel, or, where that first read failed, why (AFK-4652).
 */
export function ReleasePanel({ framing }: { framing: Framing }) {
  const { data, failure } = useReleaseDetail();
  const release = data?.release;
  if (!release) {
    if (failure) return <ReadFailed failure={failure} className={`text-2xs ${inset(framing, "px-3 py-2.5")}`} />;
    return (
      <p className={`flex items-center gap-2 text-2xs text-muted-foreground ${inset(framing, "px-3 py-2.5")}`}>
        <LoaderCircle className="size-3 animate-spin" />
        Reading the release…
      </p>
    );
  }
  return <WholePanel release={release} framing={framing} />;
}

/** Only a hub installs afk (AFK-2282): a summary with no hub view says so, and offers nothing to press. */
function WholePanel({ release, framing }: { release: ReleaseSummary; framing: Framing }) {
  if (!release.hub) return <UpToDate release={{ ...release, checkError: null }} framing={framing} caption="Only a hub installs afk" />;
  return <HubPanel release={release} hub={release.hub} framing={framing} />;
}

/** A block's own padding: a popover's rows carry it, a card's content does not. */
function inset(framing: Framing, popover: string): string {
  return framing === "popover" ? popover : "";
}

function Foot({ framing, children }: { framing: Framing; children: ReactNode }) {
  return (
    <div
      className={`flex flex-col gap-2 ${
        framing === "popover" ? "border-t border-border px-3 py-2" : "pt-1"
      }`}
    >
      {children}
    </div>
  );
}

function UpToDate({ release, framing, caption: told }: { release: ReleaseSummary; framing: Framing; caption?: string }) {
  const caption = told
    ? told
    : release.checkError
    ? `Couldn’t ask origin where main is: ${release.checkError}`
    : release.checkedAt
      ? `Up to date with main · checked ${relativeTime(release.checkedAt)}`
      : "Asking origin where main is…";
  return (
    <div className={`flex flex-col gap-0.5 ${inset(framing, "px-3 py-2.5")}`}>
      <p className="flex items-center gap-2 text-sm">
        {release.checkError ? (
          <TriangleAlert className="size-3.5 shrink-0 text-warning" />
        ) : (
          <Check className="size-3.5 shrink-0 text-success" />
        )}
        <span className="font-mono">{shortSha(release.running)}</span>
      </p>
      <p className="text-2xs text-muted-foreground">{caption}</p>
    </div>
  );
}

/** A ref standing as a word of its own: not the tail of a longer name, nor the head of a longer number. */
const refIn = (ref: string) => new RegExp(`(?<![A-Za-z0-9])${ref}(?!\\d)`);
const ANY_REF = /(?<![A-Za-z0-9])[A-Z][A-Z0-9]*-\d+(?!\d)/;
const A_REF = /^[A-Z][A-Z0-9]*-\d+$/;

/**
 * A commit subject as written, with the todo it landed linked (AFK-2220):
 * the one its `Afk-Todo` trailer names, wherever the subject names it, or
 * after the subject where it doesn't. A commit with no trailer, such as a
 * person's from before the lander wrote them, links the first ref its subject
 * names, as does one whose trailer isn't a ref. Only that one ref is linked,
 * as the pill prose wears (AFK-2751): a subject is a sentence, and a link in
 * one must stand apart from its words by more than its colour.
 */
export function Subject({ subject, todo }: { subject: string; todo?: string | null }) {
  const ref = (todo && A_REF.test(todo) ? todo : null) ?? ANY_REF.exec(subject)?.[0] ?? null;
  if (!ref) return <>{subject}</>;
  const pill = <RefPill todoRef={ref} />;
  const at = refIn(ref).exec(subject)?.index ?? -1;
  if (at < 0) return <>{subject} {pill}</>;
  // A pill is an inline block, which a line may break either side of; the
  // marks touching it ride with it, so "(AFK-12)" never leaves a bracket alone.
  const before = subject.slice(0, at);
  const after = subject.slice(at + ref.length);
  const open = /\S*$/.exec(before)![0];
  const close = /^\S*/.exec(after)![0];
  return (
    <>
      {before.slice(0, before.length - open.length)}
      <span className="whitespace-nowrap">
        {open}
        {pill}
        {close}
      </span>
      {after.slice(close.length)}
    </>
  );
}

function Behind({
  release,
  framing,
}: {
  release: ReleaseSummary;
  framing: Framing;
}) {
  const n = release.commitsAhead ?? release.commits.length;
  const unlisted = n - release.commits.length;
  const evidence = useReleaseDetail().data?.evidence ?? null;
  return (
    <>
      <div className={`flex flex-col gap-0.5 ${inset(framing, "px-3 py-2.5")}`}>
        <p className="flex items-center gap-2 font-mono text-sm">
          <span className="text-muted-foreground">{shortSha(release.running)}</span>
          <ArrowRight className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="text-primary">{shortSha(release.main)}</span>
        </p>
        <p className="text-2xs text-muted-foreground">
          You&rsquo;re on {shortSha(release.running)}. main is{" "}
          {n === 0 ? "ahead" : `${n} commit${n === 1 ? "" : "s"} ahead`}.
        </p>
      </div>
      {release.commits.length > 0 && (
        <ul
          className={
            framing === "popover"
              ? "max-h-[min(15rem,35vh)] overflow-y-auto pb-1.5"
              : "flex flex-col gap-2 py-1"
          }
        >
          {release.commits.map((c) => (
            <li
              key={c.sha}
              className={`flex items-baseline gap-2 text-xs leading-snug ${inset(framing, "px-3 py-1.5")}`}
            >
              <span className="shrink-0 font-mono text-2xs text-muted-foreground">{shortSha(c.sha)}</span>
              <span className="flex min-w-0 flex-col gap-0.5">
                <span>
                  <Subject subject={c.subject} todo={c.todo} />
                </span>
                {evidence && <Verified commit={evidence.commits.find((e) => e.sha.startsWith(c.sha)) ?? null} rangeMet={evidence.range.met} />}
              </span>
            </li>
          ))}
          {unlisted > 0 && (
            <li className={`text-2xs text-muted-foreground ${inset(framing, "px-3 py-1.5")}`}>
              {`The newest ${release.commits.length} are listed, and ${unlisted} older ${unlisted === 1 ? "commit isn’t" : "commits aren’t"}.`}
            </li>
          )}
        </ul>
      )}
      {n > 0 && evidence && <RangeEvidence evidence={evidence} framing={framing} />}
    </>
  );
}

/**
 * How one commit is verified (AFK-1751): at its Do, as the lander's export
 * of the store, by the roles before per-commit review retired, or by the
 * range review, which has read it once its line is met. A standing fail or
 * hold the range review weighs is shown, not hidden behind a hover.
 */
export function Verified({ commit, rangeMet }: { commit: ReleaseEvidence["commits"][number] | null; rangeMet: boolean }) {
  if (!commit) return null;
  const done = !LEFT_TO_RANGE[commit.how] || rangeMet;
  return (
    <span className="flex flex-col gap-0.5 text-2xs">
      <span className={`flex items-center gap-1 ${done ? (commit.how === "do" ? "text-success" : "text-muted-foreground") : "text-muted-foreground"}`}>
        {done ? <Check className="size-3 shrink-0" /> : <Circle className="size-2.5 shrink-0" />}
        {VERIFIED_WORDS[commit.how](rangeMet)}
      </span>
      {commit.note && <span className="text-warning [overflow-wrap:anywhere]">{commit.note}</span>}
    </span>
  );
}

const VERIFIED_WORDS: Record<ReleaseEvidence["commits"][number]["how"], (rangeMet: boolean) => string> = {
  do: () => "Verified at the Do",
  export: () => "The lander’s export of the store",
  role: () => "Passed by the roles",
  regenerated: (met) => (met ? "The lander’s regeneration, read by the range review" : "The lander’s regeneration, not yet read by the range review"),
  range: (met) => (met ? "Read by the range review" : "Not yet read by the range review"),
};

/**
 * The whole range's two lines (AFK-1143; AFK-1751), worded as a chain
 * step's `verified` and `range` evidence is, and Review now where no
 * release Verify covers the range and none is under way: it asks one at
 * once, where the daily ask would wait. Install now never waits on it.
 */
function RangeEvidence({ evidence, framing }: { evidence: ReleaseEvidence; framing: Framing }) {
  const { refresh } = useReleaseDetail();
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ text: string; error: boolean } | null>(null);
  // An Admin's at All clients, as the route's need says.
  const send = useWrite("POST", "/api/release/review", { kind: "all" });

  async function review() {
    if (!send) return;
    setBusy(true);
    setSaid(null);
    const res = await send<{ asked?: boolean; why?: string; error?: string }>({ body: {} });
    setBusy(false);
    refresh();
    if (!res.ok) {
      setSaid({ text: res.line, error: true });
      return;
    }
    setSaid({ text: res.data.asked ? "Asked for a release Verify of the range." : `Nothing asked: ${res.data.why ?? "a review already covers it"}.`, error: false });
  }

  return (
    <div className={`flex flex-col gap-1.5 ${inset(framing, "px-3 pb-2")}`}>
      <p className="flex items-start gap-1.5 text-2xs text-success">
        <Check className="mt-px size-3 shrink-0" />
        <span>{evidence.line}.</span>
      </p>
      <p className={`flex items-start gap-1.5 text-2xs ${evidence.range.met ? "text-success" : "text-muted-foreground"}`}>
        {evidence.range.met ? (
          <Check className="mt-px size-3 shrink-0" />
        ) : evidence.reviewing ? (
          <LoaderCircle className="mt-px size-3 shrink-0 animate-spin" />
        ) : (
          <TriangleAlert className="mt-px size-3 shrink-0 text-warning" />
        )}
        <span>{evidence.range.label}.</span>
      </p>
      {evidence.askable && send && (
        <Button variant="outline" size="sm" className="self-start" disabled={busy} onClick={review}>
          {busy ? <LoaderCircle className="animate-spin" /> : <RefreshCw />}
          Review now
        </Button>
      )}
      {said && <ReviewSaid said={said} />}
    </div>
  );
}

/** What Review now's press came to: its failure as `role="alert"` (AFK-11246), or what afk asked, muted. */
function ReviewSaid({ said }: { said: { text: string; error: boolean } }) {
  if (said.error) return <PressRefusal line={said.text} className="text-2xs" />;
  return <p className="text-2xs text-muted-foreground">{said.text}</p>;
}

/**
 * What to do after a press that may have started an install (AFK-4610), said
 * after failureLine's words (AFK-4706): a cut at afk's front door, or a
 * request that never got an answer, may still have gone through.
 */
function afterPress(failed: { status: number; data: { error?: string } }): string {
  if (failed.data.error) return "";
  if (failed.status === 0) return " Check your connection; this panel shows the install if the press went through.";
  if (failed.status === 502 || failed.status === 503 || failed.status === 504) return " Watch this panel for a minute before pressing again.";
  return " Press again, and if it answers the same, read the hub’s log for this press.";
}

/**
 * The button. One press, never a question (AFK-658): sessions carry on
 * through an install, so there is nothing to confirm.
 */
function Install({
  framing,
  label,
  body,
}: {
  framing: Framing;
  label: string;
  /** What the press sends: the delivery to install (AFK-638). */
  body: { install: string };
}) {
  const refresh = useStatusRefresh();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The gates the last press was refused on (AFK-4353), and the look they were refused beside: shown until a later
  // look reads its own, an empty one included, so gates that have since passed never linger under the button.
  const [pressed, setPressed] = useState<{ lines: string[]; gates: ReleaseGate[] | null; on: InstallWaits["overrideOn"] | null; staging: InstallWaits["staging"]; beside: unknown } | null>(null);
  // Install now's approvals so far (AFK-1041): All clients' Production approvers, for this commit.
  const { data: detail, refresh: regate } = useReleaseDetail();
  const you = useYou();
  const gate = detail?.gate ?? null;
  const fresh = !!pressed && pressed.beside === detail;
  const waits = fresh ? pressed!.lines : (detail?.waits ?? null);
  // Each line as a gate, with the delivery its Override acts on (AFK-6183): overridden here, with no visit to Releases.
  const waitGates = fresh ? pressed!.gates : (detail?.waitGates ?? null);
  const overrideOn = fresh ? pressed!.on : (detail?.overrideOn ?? null);
  // The chain step's line, which no Override lifts (AFK-6850): while it holds, its words take Install now's place,
  // saying where staging has got to, and the other lines keep their sentence and Override.
  const stepHeld = !!waitGates?.some((g) => g.key === "step" && !g.overridable && g.mark !== "met");
  const staging = fresh ? (pressed!.staging ?? null) : (detail?.staging ?? null);
  const otherGates = stepHeld ? waitGates!.filter((g) => g.key !== "step") : waitGates;
  // The step's judgement couldn't be read (AFK-9207): said where its gates go, and asked again once afk reads it again.
  const gatesUnread = fresh ? null : (detail?.gatesUnread ?? null);
  useReadAgainAt(gatesUnread?.retryAt, regate);
  // Your approval holds the button only while other approvers are still owed (AFK-4353): once the gate has every
  // approval it needs, a press confirms the release, so an approval whose install never ran isn't stranded.
  const approved = !!you && !!gate?.approvals.some((a) => a.person?.id === you.id) && gate.approvals.length < gate.needed;
  // An Admin's at All clients, as the route's need says: nobody else is offered Install now.
  const send = useWrite("POST", "/api/release", { kind: "all" });

  async function install() {
    if (!send) return;
    setBusy(true);
    setError(null);
    setPressed(null);
    // Unlocked however it ends, a request that never reached afk included. Installing… stands until the gate's
    // read after the press lands, and a failure reads under the button, as role="alert" (AFK-11246).
    const res = await send<{ error?: string; waiting?: string; unmet?: string[] } & Partial<InstallWaits>>({ body })
      .then(async (sent) => {
        refresh();
        await regate();
        return sent;
      })
      .finally(() => setBusy(false));
    if (res.ok) return;
    if (res.data.unmet?.length) {
      setPressed({ lines: res.data.unmet, gates: res.data.waitGates ?? null, on: res.data.overrideOn ?? null, staging: res.data.staging, beside: detail });
      return;
    }
    setError(localMoments(`${res.line}${afterPress(res)}`));
  }

  return (
    <Foot framing={framing}>
      {stepHeld ? (
        <p className="text-2xs text-muted-foreground [overflow-wrap:anywhere]">
          {staging ? stagingStepLine(staging) : localMoments(waitGates!.filter((g) => g.key === "step").map((g) => g.detail ?? g.label).join("; "))}
        </p>
      ) : send ? (
        <Button
          className="w-full"
          disabled={busy || approved}
          onClick={install}
        >
          {/* The act's own word while afk works on it (AFK-4707). */}
          {approved ? "You approved it" : busy ? "Installing…" : label}
        </Button>
      ) : null}
      {gate && gate.needed > 1 && (
        <p className="text-2xs text-muted-foreground">
          {gate.approvals.length} of {gate.needed} Production approvals
          {gate.approvals.length ? ` · ${gate.approvals.map((a) => (a.person?.id === you?.id ? "you" : a.name)).join(", ")}` : ""}. It installs once {gate.needed} different people have pressed it.
        </p>
      )}
      {waits && waits.length > 0 && (!stepHeld || otherGates!.length > 0) && (
        <div className="flex min-w-0 flex-col gap-0.5 text-2xs text-muted-foreground">
          <p>Install now waits on these gates. A Production approver may override one on its line.</p>
          <ul className="flex flex-col gap-1 [overflow-wrap:anywhere]">
            {otherGates && overrideOn
              ? otherGates.map((g) => (
                  <li key={g.key} className="flex flex-col gap-1">
                    <span>{localMoments(g.detail ?? g.label)}</span>
                    {g.overridable && (
                      <GateOverride
                        productId={overrideOn.productId}
                        deliveryId={overrideOn.deliveryId}
                        gate={g}
                        onChanged={() => {
                          setPressed(null);
                          regate();
                          refresh();
                        }}
                      />
                    )}
                  </li>
                ))
              : waits.map((w) => <li key={w}>{localMoments(w)}</li>)}
          </ul>
        </div>
      )}
      {gatesUnread && (
        <ReadingWords className="text-2xs [overflow-wrap:anywhere]">
          The hub&apos;s gates couldn&apos;t be read. afk reads them again at {aheadWords(gatesUnread.retryAt)}, and judges them afresh if you press Install now.
        </ReadingWords>
      )}
      <PressRefusal line={error} className="text-2xs" />
    </Foot>
  );
}

/**
 * Install now as Releases' afk gate carries it (AFK-1659): the version
 * panel's own button, sending what the panel would, the prepared delivery,
 * so its approvers' gate is the panel's. Where nothing is prepared, the line
 * that says the ops manager prepares it (AFK-5520); nothing where there is
 * nothing to install.
 */
export function ReleaseInstallButton() {
  const status = useAppStatus();
  const statusFailure = useStatusFailure();
  // Its place reads Loading… until the status answers, never as no install to make (AFK-4708), and why it couldn't be read where it failed (AFK-8508).
  if (!status) return <Loading inline failure={statusFailure} name="afk's status" />;
  const chrome = status.release ?? null;
  // Off the chrome's phase first (AFK-3924): Releases asks /api/release only when there is something to install.
  if (!chrome || chrome.phase === "current" || chrome.phase === "installing") return null;
  return <WholeInstallButton />;
}

function WholeInstallButton() {
  const { data, failure } = useReleaseDetail();
  // And then until /api/release answers, whose gate comes with the summary (AFK-4708).
  if (!data) return failure ? <ReadFailed inline failure={failure} name="Install now's gate" /> : <Loading inline />;
  const release = data.release;
  if (!release || release.phase === "current" || release.phase === "installing") return null;
  const hub = release.hub;
  if (!hub) return null;
  const p = hub.prepared;
  // An evaluated release stays installable whatever has built since (AFK-4278).
  if (p && p.state === "evaluated") {
    return <Install framing="card" label="Install now" body={{ install: p.deliveryId }} />;
  }
  if (hub.target && hub.built) return <p className="text-2xs text-muted-foreground">{preparesLine(hub)}</p>;
  return null;
}

function Failed({ release, framing }: { release: ReleaseSummary; framing: Framing }) {
  const failure = release.failure;
  if (!failure) return null;
  return (
    <>
      <div className={`flex flex-col gap-1 ${inset(framing, "px-3 py-2.5")}`}>
        <p className="flex items-center gap-1.5 text-sm font-medium">
          <TriangleAlert className="size-3.5 shrink-0 text-destructive" />
          <span>
            <span className="font-mono font-normal">{failure.target}</span> didn&rsquo;t install
          </span>
        </p>
        <p className="text-2xs text-muted-foreground">
          {failure.reason}, so afk is still on {shortSha(release.running)}. Try again, or install a
          newer commit once main has one.
        </p>
      </div>
      {failure.tail.length > 0 && (
        <div className={`flex min-w-0 flex-col gap-1.5 ${inset(framing, "px-3 pb-2.5")}`}>
          <ScrollRegion
            as="pre"
            label="Install log"
            className="max-h-40 overflow-auto whitespace-pre-wrap rounded-lg border border-border bg-background px-2.5 py-2 font-mono text-2xs leading-4 text-muted-foreground [overflow-wrap:anywhere]"
          >
            {failure.tail.join("\n")}
          </ScrollRegion>
          <span className="truncate font-mono text-2xs text-muted-foreground">
            {failure.logPath}
          </span>
        </div>
      )}
    </>
  );
}

/**
 * The last Install now that failed before anything ran (AFK-5422), from the
 * delivery's row: the failed line, and the script's last lines, redacted.
 * The release stays evaluated, so Install now beneath it tries again.
 */
function PressFailure({ failure, deliveryId, framing }: { failure: { why: string; tail: string[] }; deliveryId: string; framing: Framing }) {
  return (
    <div className={`flex min-w-0 flex-col gap-1.5 ${inset(framing, "px-3 pb-2")}`}>
      <p className="text-2xs text-destructive">Install now didn&rsquo;t start: {localMoments(failure.why)}.</p>
      <ScrollRegion
        as="pre"
        label="Install now log"
        className="max-h-40 overflow-auto whitespace-pre-wrap rounded-lg border border-border bg-background px-2.5 py-2 font-mono text-2xs leading-4 text-muted-foreground [overflow-wrap:anywhere]"
      >
        {failure.tail.join("\n")}
      </ScrollRegion>
      <span className="truncate font-mono text-2xs text-muted-foreground">delivery {deliveryId}</span>
    </div>
  );
}

/* ---------------------------------------------------------------------------
 * On a hub (AFK-638): afk's release train. Each landing on afk is built in
 * the cell that serves afk's client; the ops manager prepares one, writing the
 * installation's repo to name it and reading what the hub delivery would
 * change, and puts it on staging. The ops manager's promotion takes it on to
 * the hub once its gates pass; Install now, a Production approver's own press,
 * confirms exactly that change set too (AFK-5520).
 * ------------------------------------------------------------------------- */

/** What a built release no person can prepare says instead (AFK-5520): the ops manager prepares it, or afk where its lines name it (AFK-9441). */
export const OPS_PREPARES = "The ops manager prepares this release and puts it on staging; Install now appears once it is prepared.";
export const AFK_PREPARES = "afk prepares this release and puts it on staging; Install now appears once it is prepared.";
const preparesLine = (hub: HubReleaseView) => (hub.afkPrepares ? AFK_PREPARES : OPS_PREPARES);

function HubPanel({
  release,
  hub,
  framing,
}: {
  release: ReleaseSummary;
  hub: HubReleaseView;
  framing: Framing;
}) {
  const p = hub.prepared;
  // An evaluated release stays installable whatever has built since (AFK-4278): the person chooses it or the newer build.
  const ready = p && p.state === "evaluated";
  const newer = ready && hub.built && hub.built.id !== p.buildId && p.stale ? hub.built : null;
  return (
    <>
      {release.phase === "available" ? (
        <Behind release={release} framing={framing} />
      ) : release.phase === "installing" ? (
        <div className={`flex flex-col gap-0.5 ${inset(framing, "px-3 py-2.5")}`}>
          <p className="flex items-center gap-2 text-sm font-medium">
            <LoaderCircle className="size-3.5 shrink-0 animate-spin text-primary" />
            <span>
              {hub.step ? "Preparing" : "Installing"}{" "}
              <span className="font-mono font-normal text-primary">{release.install?.target}</span>
            </span>
          </p>
          {release.install?.line && <p className="truncate font-mono text-2xs text-muted-foreground">{release.install.line}</p>}
        </div>
      ) : release.phase === "failed" ? (
        <Failed release={release} framing={framing} />
      ) : (
        <UpToDate release={{ ...release, checkError: null }} framing={framing} caption="Runs the newest release built from afk’s main" />
      )}
      {hub.building && (
        <p className={`flex items-center gap-1.5 text-2xs text-muted-foreground ${inset(framing, "px-3 pb-2")}`}>
          <LoaderCircle className="size-3 animate-spin" />
          Building <span className="font-mono">{shortSha(hub.building.sha)}</span> in the cell
          {p && p.sha !== hub.building.sha ? ", newer than the prepared release" : ""}
        </p>
      )}
      {hub.latest?.state === "failed" && (!hub.built || hub.latest.createdAt > hub.built.createdAt) && (
        <p className={`text-2xs text-destructive ${inset(framing, "px-3 pb-2")}`}>
          <span className="font-mono">{shortSha(hub.latest.sha)}</span> didn&rsquo;t build in the cell
          {hub.latest.output ? `: ${hub.latest.output.split("\n").filter(Boolean).slice(-1)[0]}` : ""}
        </p>
      )}
      {hub.error && <p className={`text-2xs text-destructive ${inset(framing, "px-3 pb-2")}`}>Preparing didn&rsquo;t finish: {hub.error}</p>}
      {release.phase !== "installing" && hub.built && (release.phase === "available" || release.phase === "failed") && (hub.waiting?.length ?? 0) > 0 && (
        <div className={inset(framing, "px-3 pb-2")}>
          <Unblocks label="Unblocks" needs={hub.waiting!.map((w) => ({ id: w.todoId, ref: w.ref, title: w.title }))} className="" />
        </div>
      )}
      {release.phase !== "installing" && hub.built && (release.phase === "available" || release.phase === "failed") && (
        ready ? (
          <>
            <div className={`flex min-w-0 flex-col gap-1.5 ${inset(framing, "px-3 pb-2.5")}`}>
              <p className="text-2xs text-muted-foreground">
                {p.by === "ops_manager" ? "The ops manager prepared this release. " : p.by === "afk" ? "afk prepared this release. " : ""}
                The hub delivery would change this.{" "}
                {hub.byAfk
                  ? "afk delivers it to the hub once the gates are met; Install now delivers it sooner, once stg-hub has run it. Sessions in cells carry on while the hub restarts."
                  : "The ops manager’s promotion delivers exactly it once the gates pass, or a Production approver’s Install now does: sessions in cells carry on while the hub restarts."}
              </p>
              <ChangeSetText
                className="max-h-48 overflow-auto whitespace-pre-wrap rounded-lg border border-border bg-background px-2.5 py-2 font-mono text-2xs leading-4 text-muted-foreground [overflow-wrap:anywhere]"
                text={p.changeText}
              />
            </div>
            {hub.pressed?.error ? (
              <p role="alert" className={`text-2xs text-destructive ${inset(framing, "px-3 pb-2")}`}>{hub.pressed.error}</p>
            ) : (
              p.pressFailure && <PressFailure failure={p.pressFailure} deliveryId={p.deliveryId} framing={framing} />
            )}
            <Install framing={framing} label="Install now" body={{ install: p.deliveryId }} />
            {newer && (
              <>
                <p className={`text-2xs text-muted-foreground ${inset(framing, "px-3 pb-2")}`}>
                  Install now installs <span className="font-mono">{shortSha(p.sha)}</span>, as prepared. <span className="font-mono">{shortSha(newer.sha)}</span> has built since: {hub.afkPrepares ? "afk" : "the ops manager"} prepares it and puts it on staging.
                </p>
                <HoldLine hold={hub.hold} framing={framing} />
              </>
            )}
          </>
        ) : !hub.target ? (
          <p className={`text-2xs text-muted-foreground ${inset(framing, "px-3 pb-2.5")}`}>
            This hub builds afk&rsquo;s releases and lists no target to promote them through.
          </p>
        ) : (
          <>
            <p className={`text-2xs text-muted-foreground ${inset(framing, "px-3 pb-2.5")}`}>
              {p?.stale ? "A newer release has built since the last was prepared. " : ""}
              {preparesLine(hub)}
            </p>
            <HoldLine hold={hub.hold} framing={framing} />
          </>
        )
      )}
    </>
  );
}

/**
 * The ops manager's hold on new releases (AFK-5884), said under a built
 * release nothing has prepared, as why the ops manager hasn't prepared it,
 * and never under Install now (AFK-5520).
 */
function HoldLine({ hold, framing }: { hold: HubReleaseView["hold"]; framing: Framing }) {
  if (!hold) return null;
  return (
    <p className={`text-2xs text-muted-foreground [overflow-wrap:anywhere] ${inset(framing, "px-3 pb-2.5")}`}>
      <RefText text={holdLine(hold)} />
    </p>
  );
}

