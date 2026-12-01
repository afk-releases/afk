"use client";

import { Minus, Plus } from "lucide-react";
import { differenceInDays } from "date-fns/differenceInDays";
import { ROLE_LABEL } from "@/lib/domain/jobs";
import { type Product } from "@/lib/domain/products";
import { PASS_INTERVAL_FIELD, PASS_LABEL, PASS_LAST_AT_FIELD, PASS_ROLE, type PassKind } from "@/lib/domain/sessions";
import { Button } from "@/components/ui/button";
import { Card } from "./OverviewCard";
import Loading from "./Loading";
import PressRefusal from "./PressRefusal";
import { useRecordedPress } from "./useRecordedPress";
import { useWrite } from "./useWrite";

/*
 * The passes' cards (AFK-832): the codebase pass on the Tech lead's
 * page, the UX pass on the UX manager's and the security pass on the
 * Security lead's (AFK-992) and the operations pass on the ops manager's
 * (AFK-2878), moved there from the product's Overview. With the role on, its schedule (`PassScheduleCard`); with it
 * off, a pass started by hand without switching it on (AFK-393).
 */

/** Commits without a codebase pass at which the meter goes peach and full. */
const ARCH_PASS_THRESHOLD = 30;

/** How far the codebase pass's commit stepper moves at a press (AFK-2561): four presses reach Q9's 200. */
const COMMIT_STEP = 50;

/**
 * What the schedule steppers mean, true in each state (AFK-1991): how often
 * the role runs the pass on its own, or that it runs only on Run now.
 */
export function scheduleCaption(role: string, days: number | null, commits: number | null): string {
  // "Tech lead" reads "the tech lead" mid-sentence; "UX manager" keeps its capitals.
  const who = `The ${/^[A-Z][a-z]/.test(role) ? role[0].toLowerCase() + role.slice(1) : role}`;
  const every = [
    days !== null && `every ${days === 1 ? "day" : `${days} days`}`,
    commits !== null && `after ${commits} commit${commits === 1 ? "" : "s"}`,
  ].filter(Boolean);
  if (every.length === 0) return `${who} runs this only when someone presses Run now.`;
  const when = every.length === 2 ? `${every[0]} or ${every[1]}, whichever comes first` : every[0];
  return `${who} runs this on its own ${when}. Run now starts it any time.`;
}

/**
 * A pass on its own schedule (AFK-341): days since its last stamp, an
 * interval stepper (Never .. N days) and Run now, which wakes the pass's
 * role — `tech_lead` for architecture, `ux_manager` for UX — the same way
 * the pass-schedule sweep does. Shown once the owning role is on, replacing
 * `ArchPassCard`'s commit meter for architecture: two ways to start the same
 * pass on one card is what TODO-73 is open about, so this is the only one
 * from here. The stepper shows on every product, a demo cadence or none
 * (AFK-1906): a deck no longer starts a pass.
 *
 * The codebase pass has a second stepper, a commit count (AFK-2561):
 * whichever of the two comes first makes it due. Its figure is
 * `commitsSinceArchPass`, which the page already holds, so nothing more forks.
 */
export function PassScheduleCard({
  product,
  pass,
  commitsSinceArchPass = null,
  onChanged,
  onRunPass,
  runPassBusy,
  moneyWait = null,
  moneyWaitRead = null,
  notDue = null,
  notDueRead = null,
}: {
  product: Product;
  pass: PassKind;
  commitsSinceArchPass?: number | null;
  /** The read the page starts once afk answers a press: a stepper holds its figure until it lands. */
  onChanged: () => unknown;
  /** Null where Run now isn't the reader's to press. */
  onRunPass: ((pass: PassKind) => void) | null;
  runPassBusy: PassKind | null;
  /** "Waits for money: …" while this pass is due and held for money (AFK-1948); null otherwise. */
  moneyWait?: string | null;
  /**
   * The money-wait read until its first answer (AFK-8506): held, the line's
   * place reads Loading…; failed, the shared line. Null once it answered.
   */
  moneyWaitRead?: { failure: string | null } | null;
  /** Why the schedule can't make this pass due yet, where something outside it holds it (AFK-2878); null otherwise. */
  notDue?: string | null;
  /**
   * The read `notDue` comes from until its first answer (AFK-8506): held, the
   * line's place reads Loading…; failed, the shared line. Null once it answered,
   * and for a pass nothing outside the schedule holds.
   */
  notDueRead?: { failure: string | null } | null;
}) {
  const lastAt = product[PASS_LAST_AT_FIELD[pass]];
  const byCommits = pass === "architecture";
  const busy = runPassBusy === pass;

  const since = lastAt ? differenceInDays(new Date(), new Date(lastAt)) : null;
  const sinceLine = since === null ? "Never run" : `${since} day${since === 1 ? "" : "s"} since the last pass`;
  const commitsLine =
    byCommits && commitsSinceArchPass !== null
      ? ` · ${commitsSinceArchPass} commit${commitsSinceArchPass === 1 ? "" : "s"}`
      : "";

  return (
    <Card
      label={PASS_LABEL[pass]}
      action={
        onRunPass && (
          <Button variant="outline" size="sm" onClick={() => onRunPass(pass)} disabled={busy}>
            {busy ? "Starting…" : "Run now"}
          </Button>
        )
      }
    >
      <p className="text-sm text-muted-foreground">
        {sinceLine}
        {commitsLine}
      </p>
      {/* Until the read behind it answers the card claims neither due nor not (AFK-8506). */}
      {notDueRead ? (
        <Loading failure={notDueRead.failure} name="When this pass is next due" />
      ) : (
        notDue && <p className="text-sm text-muted-foreground">{notDue}</p>
      )}
      {/* Until the money-wait read answers the card claims no wait either way (AFK-8506). */}
      {moneyWaitRead ? (
        <Loading failure={moneyWaitRead.failure} name="What this pass waits for" />
      ) : (
        moneyWait && <p className="text-sm text-warning">{moneyWait}</p>
      )}
      <ScheduleSteppers product={product} pass={pass} onChanged={onChanged} />
    </Card>
  );
}

/**
 * A pass's schedule steppers and what they mean (AFK-341, AFK-2561): days
 * between passes, and for the codebase pass a commit count too. Each is a
 * press afk only records (AFK-11245): drawn at once, and back to what afk
 * holds on a refusal, which reads under them.
 */
function ScheduleSteppers({ product, pass, onChanged }: { product: Product; pass: PassKind; onChanged: () => unknown }) {
  const field = PASS_INTERVAL_FIELD[pass];
  const byCommits = pass === "architecture";
  // The schedule is an Admin's of the product to set; a Member reads it (AFK-2034).
  const patch = useWrite("PATCH", `/api/products/${encodeURIComponent(product.id)}`, product.id);
  const what = `Couldn't change the ${PASS_LABEL[pass].toLowerCase()}'s schedule`;
  const sends = patch && {
    days: (next: number | null) => patch({ body: { [field]: next } }),
    commits: (next: number | null) => patch({ body: { archPassIntervalCommits: next } }),
  };
  const daysPress = useRecordedPress(product[field], sends?.days, what, onChanged);
  const commitsPress = useRecordedPress(product.archPassIntervalCommits, sends?.commits, what, onChanged);
  const days = daysPress.shown;
  const commits = commitsPress.shown;
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="min-w-48 flex-1 text-xs text-muted-foreground">
          {scheduleCaption(ROLE_LABEL[PASS_ROLE[pass]], days, byCommits ? commits : null)}
        </p>
        <div className="flex shrink-0 flex-col items-end gap-2">
          <Stepper
            label={`${PASS_LABEL[pass]} schedule`}
            unit="days"
            wide={byCommits}
            shown={days === null ? "Never" : `${days}d`}
            readOnly={!patch}
            lowerDisabled={days === null}
            onLower={() => days !== null && daysPress.press(days <= 1 ? null : days - 1)}
            onRaise={() => daysPress.press((days ?? 0) + 1)}
          />
          {byCommits && (
            <Stepper
              label={`${PASS_LABEL[pass]} commit count`}
              unit="commits"
              wide
              shown={commits === null ? "Never" : `${commits} commits`}
              readOnly={!patch}
              lowerDisabled={commits === null}
              onLower={() => commits !== null && commitsPress.press(commits <= COMMIT_STEP ? null : commits - COMMIT_STEP)}
              onRaise={() => commitsPress.press((commits ?? 0) + COMMIT_STEP)}
            />
          )}
        </div>
      </div>
      <PressRefusal line={daysPress.failure ?? commitsPress.failure} />
    </>
  );
}

/**
 * One schedule stepper: Lower and Raise either side of what it holds, named
 * for its unit as the UX standard names a stepper's buttons. `wide` where two
 * stand stacked, so they line up whatever each holds. `readOnly`, for a
 * reader who may not set it, still shows what it holds, with both disabled.
 */
function Stepper({
  label,
  unit,
  wide = false,
  shown,
  readOnly,
  lowerDisabled,
  onLower,
  onRaise,
}: {
  label: string;
  unit: string;
  wide?: boolean;
  shown: string;
  readOnly: boolean;
  lowerDisabled: boolean;
  onLower: () => void;
  onRaise: () => void;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className="flex items-center overflow-hidden rounded-md border border-border"
    >
      <Button
        variant="ghost"
        size="icon"
        aria-label={`Lower the ${unit} between passes`}
        className="rounded-none text-muted-foreground focus-visible:ring-inset"
        disabled={readOnly || lowerDisabled}
        onClick={onLower}
      >
        <Minus className="size-3.5" strokeWidth={2.5} />
      </Button>
      <span className={`${wide ? "min-w-28" : "min-w-14"} self-stretch flex items-center justify-center border-x border-border px-2 font-mono text-sm font-semibold tabular-nums`}>
        {shown}
      </span>
      <Button
        variant="ghost"
        size="icon"
        aria-label={`Raise the ${unit} between passes`}
        className="rounded-none text-muted-foreground focus-visible:ring-inset"
        disabled={readOnly}
        onClick={onRaise}
      >
        <Plus className="size-3.5" strokeWidth={2.5} />
      </Button>
    </div>
  );
}

/**
 * The anti-mud nudge, as an actual meter: how many commits have landed since
 * anyone looked at the shape of this thing, against the threshold where that
 * starts to matter. Peach and full at the threshold or when no pass has ever
 * run; a bare rail when there is nothing to measure.
 */
export function ArchPassCard({
  commitsSinceArchPass,
  everRun,
  onArchPass,
  archPassBusy,
}: {
  commitsSinceArchPass: number | null;
  everRun: boolean;
  onArchPass: () => void;
  archPassBusy: boolean;
}) {
  const loud = commitsSinceArchPass !== null && (!everRun || commitsSinceArchPass >= ARCH_PASS_THRESHOLD);
  const fraction =
    commitsSinceArchPass === null
      ? 0
      : Math.min(1, commitsSinceArchPass / ARCH_PASS_THRESHOLD);

  return (
    <Card
      label="Codebase pass"
      // One press starts one pass (AFK-323). The button is the launch now
      // that there is no tab to hand a prompt across, so it holds itself shut
      // while the POST is in flight rather than leaving a second press to
      // start a second conversation.
      action={
        <Button variant="outline" size="sm" onClick={onArchPass} disabled={archPassBusy}>
          {archPassBusy ? "Starting…" : "Run a codebase pass now"}
        </Button>
      }
    >
      <p className={`text-sm ${loud ? "text-warning" : "text-muted-foreground"}`}>
        {commitsSinceArchPass === null
          ? "Meter unavailable — no commits yet"
          : everRun
            ? `${commitsSinceArchPass} commit${commitsSinceArchPass === 1 ? "" : "s"} since the last pass`
            : `Never run — ${commitsSinceArchPass} commit${commitsSinceArchPass === 1 ? "" : "s"} unexamined`}
      </p>
      <div className="h-1.5 overflow-hidden rounded-full bg-border">
        <div
          className={`h-full rounded-full ${loud ? "bg-warning" : "bg-muted-foreground"}`}
          style={{ width: `${(loud ? 1 : fraction) * 100}%` }}
        />
      </div>
      <p className="text-xs text-muted-foreground">
        {commitsSinceArchPass === null
          ? "Nothing to examine until the first commit lands."
          : `The nudge turns peach past ${ARCH_PASS_THRESHOLD} commits.`}{" "}
        Runs once, without switching the tech lead on.
      </p>
    </Card>
  );
}

/**
 * The UX pass where `ux_manager` is off (AFK-393) — `ArchPassCard`'s twin, so
 * neither pass needs its role on to be run by hand. No meter: a UX pass is
 * stamped with a time rather than a commit (AFK-337), and most commits touch
 * no screen, so days since the last one is all there is to say.
 */
export function UxPassCard({
  lastUxPassAt,
  onUxPass,
  uxPassBusy,
}: {
  lastUxPassAt: string | null;
  onUxPass: () => void;
  uxPassBusy: boolean;
}) {
  const since = lastUxPassAt ? differenceInDays(new Date(), new Date(lastUxPassAt)) : null;
  return (
    <Card
      label="UX pass"
      action={
        <Button variant="outline" size="sm" onClick={onUxPass} disabled={uxPassBusy}>
          {uxPassBusy ? "Starting…" : "Run a UX pass now"}
        </Button>
      }
    >
      <p className="text-sm text-muted-foreground">
        {since === null ? "Never run" : `${since} day${since === 1 ? "" : "s"} since the last pass`}
      </p>
      <p className="text-xs text-muted-foreground">Runs once, without switching the UX manager on.</p>
    </Card>
  );
}

