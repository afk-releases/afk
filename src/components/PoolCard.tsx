"use client";

import { useState } from "react";
import Link from "next/link";
import { differenceInCalendarDays } from "date-fns/differenceInCalendarDays";
import { format } from "date-fns/format";
import { formatDistanceToNowStrict } from "date-fns/formatDistanceToNowStrict";
import { CreditCard, KeyRound, Plus, TriangleAlert, X } from "lucide-react";
import { CHOICE_INPUT, RadioDot } from "@/components/ChoiceMark";
import { type AccountBudgetStatus, type AccountLimitStatus } from "@/lib/domain/chrome-status";
import { isPaidProvider, PROVIDER_LABEL, type AccountProvider, type AccountWithClients, type PoolLevel } from "@/lib/domain/clients";
import { useDetail } from "@/lib/client-data";
import { figureBeside, weekPace } from "@/lib/limit-share";
import { aheadWords } from "@/lib/moment-words";
import { possessive } from "@/lib/hold-words";
import { readAgoLine } from "@/lib/reading-age";
import { formatSpendUsd } from "@/lib/spend-figures";
import { uncappedFigure } from "@/lib/spend-format";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import type { AccountHolds } from "./AccountHolder";
import BudgetsDialog from "./BudgetsDialog";
import Card from "./SettingsCard";
import Loading from "./Loading";
import { useStatusFailure } from "./useStatusFailure";
import { useAccountMeters } from "./useAccountMeters";
import { ReadFailed } from "./Loading";
import { useMinuteTick } from "./windowed";
import { useWrite } from "./useWrite";
import { usePressFailure } from "./usePressFailure";
import PressRefusal from "./PressRefusal";

/** `/api/pools?scope=…` (AFK-2754): a level's pool as it runs, and its pick. */
export interface PoolPayload {
  own: boolean;
  inEffect: boolean;
  whyNot: string | null;
  fromName: string;
  members: PoolMemberPayload[];
  pick: { accountId: string | null; name: string | null; backAt: string | null };
  /**
   * The pick for a new Do of `size` with the room kept for each account's
   * running sessions counted (AFK-12491): its account, null where none fits
   * one. Null where afk has no reading of them, or the pool isn't in effect.
   */
  room?: { size: string; accountId: string | null; name: string | null } | null;
  /** The accounts this person may add here (AFK-3018): the picker offers only these. */
  usable: { accountId: string; name: string; provider: AccountProvider }[];
}

export interface PoolMemberPayload {
  accountId: string;
  name: string;
  provider: AccountProvider;
  /** A subscription's ceiling, 1–100 (100 is none); null on a paid account. */
  stopAt: number | null;
  /** The raw week, 0–100, as the pick reads it; a Kiro seat's month of credits, with its start (AFK-6742). */
  week: { percent: number; resetsAt: string; startsAt?: string } | null;
  /** `credits` where a Kiro seat's month of credits holds it, never a stamp with a reason of its own (AFK-10848). */
  passed: { kind: string; why: string; until: string | null; credits?: true } | null;
  /** Passed over for the sessions running on it (AFK-12491): how many hold room there. Nothing waits on it, and nothing is wrong. */
  running?: number;
}

const keyOf = (l: PoolLevel) => (l.kind === "all" ? "all" : `${l.kind}:${l.id}`);
const poolUrl = (l: PoolLevel) => `/api/pools?scope=${encodeURIComponent(keyOf(l))}`;

/** "A", "A and B", "A, B and C". */
function andList(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** A ceiling or out-of-usage pill's time: "21:00", "Mon 21:00", "Mon 6 Nov, 21:00" a week off (AFK-4754). */
const until = (iso: string, now = new Date()) => aheadWords(iso, now);

/** When a ceiling lifts, as the New work line says it: "at 14:00", "on Thu at 14:00", "on Thu 6 Nov at 14:00". */
function resetsWords(iso: string, now = new Date()): string {
  const d = new Date(iso);
  const days = differenceInCalendarDays(d, now);
  if (days <= 0) return format(d, "'at' HH:mm");
  return format(d, days < 7 ? "'on' EEE 'at' HH:mm" : "'on' EEE d MMM 'at' HH:mm");
}

/**
 * Whether a member is out of its usage or credits; a Kiro seat is only where
 * its credits hold it, so a cloud lock's stamp reads as held (AFK-10848).
 */
const outOfUsage = (m: PoolMemberPayload) => (m.passed?.kind === "usage" || m.passed?.kind === "week") && (m.provider !== "kiro" || !!m.passed.credits);

/** Why one member is passed over, as the New work line says it. */
function passedWords(m: PoolMemberPayload): string | null {
  const p = m.passed;
  if (m.running !== undefined) return `${possessive(m.name)} room left is kept for the ${m.running} ${m.running === 1 ? "session" : "sessions"} running on it, so only smaller work starts there`;
  if (!p) return null;
  // A seat's window is its month of credits (AFK-10677).
  if (p.kind === "ceiling" && p.until) return `${m.name} is at its ceiling until ${m.week?.startsAt ? "its credits reset" : "the week resets"} ${resetsWords(p.until)}`;
  if (outOfUsage(m) && p.until) {
    return m.provider === "kiro" ? `${m.name}'s credits are used up until ${until(p.until)}` : `${m.name} is out of usage until ${until(p.until)}`;
  }
  return p.why.replace(/\.$/, "");
}

/** A member's pill: at its ceiling, out of usage, otherwise held, or in use. */
function MemberPill({ m, inUse }: { m: PoolMemberPayload; inUse: boolean }) {
  const p = m.passed;
  const pill = "shrink-0 rounded-sm border border-border px-1.5 text-2xs text-muted-foreground";
  if (p?.kind === "ceiling") return <span className={pill}>At ceiling{p.until ? ` until ${until(p.until)}` : ""}</span>;
  if (p && outOfUsage(m)) {
    return (
      <span className={pill}>
        {m.provider === "kiro" ? "Out of credits" : "Out of usage"}
        {p.until ? ` until ${until(p.until)}` : ""}
      </span>
    );
  }
  if (p) return <span className={pill}>Held</span>;
  // Passed over for its running sessions (AFK-12491): never Held, since nothing waits on it.
  if (m.running !== undefined) return <span className={pill}>{m.running} running</span>;
  if (!inUse) return null;
  return (
    <span className="flex shrink-0 items-center gap-1 rounded-sm bg-primary/15 px-1.5 text-2xs text-primary">
      <span aria-hidden className="size-1.5 rounded-full bg-primary" />
      In use
    </span>
  );
}

const TONE_TEXT = { neutral: "text-foreground", warning: "text-warning", destructive: "text-destructive" };
const TONE_BG = { neutral: "bg-primary", warning: "bg-warning", destructive: "bg-destructive" };

/**
 * A subscription member's week: its figure rounded down beside its ceiling
 * (`figureBeside`), a meter coloured by pace with the ceiling as a peach
 * tick, pace and reset; then its five-hour window from the status read,
 * and how old its reading is once that is past 15 minutes (AFK-2692).
 */
function WeekFigures({ m, limit }: { m: PoolMemberPayload; limit?: AccountLimitStatus | MetersUnread }) {
  useMinuteTick();
  // A Kiro seat's window is its month of credits (AFK-6742), read as a week is.
  const credits = m.provider === "kiro";
  if (!m.week) {
    return (
      <p className="text-xs text-muted-foreground">
        {credits ? "No reading yet: the month's credits show once afk reads the seat." : "No reading yet: the week shows once a session runs on this account."}
      </p>
    );
  }
  // A seat with no cap is stored at 0 (`recordCreditsReading`), and only the status says it has none (AFK-8508).
  if (credits && m.week.percent === 0 && limit && "unread" in limit) {
    if (limit.unread === "withheld") return <p className="text-xs text-muted-foreground">The month&apos;s credits show only to an Admin at All clients.</p>;
    return <Loading className="text-xs" failure={limit.failure} name="afk's status" />;
  }
  const read = limit && "unread" in limit ? undefined : limit;
  const figure = figureBeside(m.week.percent);
  const { pace, tone } = weekPace({ utilization: m.week.percent, resetsAt: m.week.resetsAt, startsAt: m.week.startsAt }, Date.now());
  const resets = new Date(m.week.resetsAt);
  const ceiling = m.stopAt !== null && m.stopAt < 100 ? m.stopAt : null;
  const five = read?.fiveHour;
  const age = read?.week ? readAgoLine(read.week.readAt, Date.now()) : null;
  // A Kiro seat with no cap (AFK-7193): its credits used and its reset, with no share, meter or pace.
  const uncapped = read?.week?.uncapped;
  if (uncapped) {
    return (
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
        <span className="text-xl font-semibold tracking-tight">{uncappedFigure(uncapped)}</span>
        <span className="text-xs text-muted-foreground">
          this month · no cap · resets {format(resets, "EEE d MMM, HH:mm")} · in {formatDistanceToNowStrict(resets)}
        </span>
        {age && <span className="basis-full text-xs text-muted-foreground">{age}</span>}
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
      <span className={`text-xl font-semibold tracking-tight ${TONE_TEXT[tone]}`}>{figure}%</span>
      <span aria-hidden className="relative h-1.5 w-28 shrink-0 self-center">
        <span className="block h-full overflow-hidden rounded-full bg-secondary">
          <span className={`block h-full rounded-full ${TONE_BG[tone]}`} style={{ width: `${figure}%` }} />
        </span>
        {ceiling !== null && (
          <span data-ceiling-tick className="absolute -inset-y-0.5 w-0.5 -translate-x-1/2 rounded-full bg-warning" style={{ left: `${ceiling}%` }} />
        )}
      </span>
      <span className="text-xs text-muted-foreground">
        {credits ? "of the month's credits" : "of the week"} · pace {pace}% · resets {format(resets, "EEE d MMM, HH:mm")} · in{" "}
        {formatDistanceToNowStrict(resets)}
      </span>
      {five && five.utilization !== null && (
        <span className="basis-full text-xs text-muted-foreground sm:basis-auto">
          <span className="font-medium text-foreground">{figureBeside(five.utilization)}%</span> of 5 hours · resets{" "}
          {format(new Date(five.resetsAt), "HH:mm")}
        </span>
      )}
      {age && <span className="basis-full text-xs text-muted-foreground">{age}</span>}
    </div>
  );
}

/**
 * What the status hasn't told this reader about the accounts' meters and
 * budgets (AFK-8508): still on its way, with why its first read failed if it
 * did, or sent to nobody but an Admin at All clients.
 */
type MetersUnread = { unread: "loading"; failure: string | null } | { unread: "withheld" };

/** A paid member's money: its daily budget, and its week where one is set. */
function BudgetFigures({ budget }: { budget?: AccountBudgetStatus }) {
  const daily = budget?.periods.find((p) => p.period === "daily");
  const weekly = budget?.periods.find((p) => p.period === "weekly");
  // The status read carries every paid account's periods; until it arrives there is nothing true to say.
  if (!budget || !daily) return null;
  return (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
      <span className="text-xl font-semibold tracking-tight">{formatSpendUsd(daily.spentUsd)}</span>
      <span className="text-xs text-muted-foreground">
        {daily.budgetUsd !== null ? `of the ${formatSpendUsd(daily.budgetUsd, "whole")} daily budget` : "today, with no daily budget"} · resets {daily.resets.replace(/^at /, "")}
      </span>
      {weekly?.budgetUsd != null && (
        <span className="text-xs text-muted-foreground">
          <span className="font-medium text-foreground">{formatSpendUsd(weekly.spentUsd)}</span> of {formatSpendUsd(weekly.budgetUsd, "whole")} this week
        </span>
      )}
    </div>
  );
}

/** Stop at: a whole percentage of the week, 1–100, saved when it is left or Enter is pressed. */
function StopAt({ m, onSave }: { m: PoolMemberPayload; onSave: (stopAt: number) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? String(m.stopAt ?? 100);
  const id = `stop-at-${m.accountId}`;
  const commit = () => {
    if (draft === null) return;
    const n = Number(draft);
    setDraft(null);
    if (Number.isInteger(n) && n >= 1 && n <= 100 && n !== (m.stopAt ?? 100)) onSave(n);
  };
  return (
    <span className="flex items-center gap-2">
      <label htmlFor={id} className="text-xs text-muted-foreground">
        Stop at
      </label>
      <span className="relative">
        <Input
          id={id}
          type="number"
          inputMode="numeric"
          min={1}
          max={100}
          step={1}
          value={shown}
          aria-label={`Stop at, percent of ${m.provider === "kiro" ? "the month's credits" : "the week"}, for ${m.name}`}
          className="w-20 pr-6 text-right"
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit();
            if (e.key === "Escape") setDraft(null);
          }}
        />
        <span aria-hidden className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 text-xs text-muted-foreground">
          %
        </span>
      </span>
    </span>
  );
}

/** The accounts' meters, null until the status answers and none for a reader it sends none (AFK-8508), and each account's limit and budget from them. */
function usePoolMeters() {
  const meters = useAccountMeters();
  const statusFailure = useStatusFailure();
  const unread: MetersUnread | null = meters === null ? { unread: "loading", failure: statusFailure } : meters === "withheld" ? { unread: "withheld" } : null;
  const limitOf = (id: string) => unread ?? (meters && meters !== "withheld" ? meters.limits.get(id) : undefined);
  const budgetOf = (id: string) => (meters && meters !== "withheld" ? meters.budgets.get(id) : undefined);
  return { meters, statusFailure, unread, limitOf, budgetOf };
}

/**
 * A level's Claude account pool (AFK-2757, the design *Claude account pools
 * in Settings*): one component at All clients (its *Default pool*), a client
 * and a product. Below All clients it offers *Same as ⟨the level above⟩*
 * first, then *A pool of its own*, in that order whatever is chosen. Its
 * members are in the order afk uses them, each with its week, five-hour
 * window, holder warning, Stop at and Remove, read from the pool API
 * (`/api/pools`, AFK-2754) and written back whole through it.
 */
export default function PoolCard({
  level,
  name,
  parent,
  accountsHref,
}: {
  level: PoolLevel;
  /** The level's name, as its lines say it. */
  name: string;
  /** The level above, where there is one: its name, its pool, and its Settings. */
  parent?: { name: string; level: PoolLevel; href: string };
  /** All clients › Model accounts, from the scope you are at. */
  accountsHref: string;
}) {
  const pool = useDetail<PoolPayload>(poolUrl(level));
  const up = useDetail<PoolPayload>(poolUrl(parent?.level ?? { kind: "all" }));
  // What each subscription would hold of this level's work (AFK-1053).
  const holds = useDetail<AccountHolds>(`/api/accounts/holds?scope=${encodeURIComponent(keyOf(level))}`);
  const accounts = useDetail<{ accounts: AccountWithClients[] }>("/api/accounts");
  const [budgeting, setBudgeting] = useState<AccountWithClients | null>(null);
  const { meters, statusFailure, unread, limitOf, budgetOf } = usePoolMeters();
  // Null until the holds read answers: no row says it is free of a holder before then (AFK-8506).
  const warnings = holds.data?.warnings ?? null;

  // The pool is written whole through the pool API, where the route
  // manifest lets this person write it at this level (AFK-2034).
  const send = useWrite("PUT", poolUrl(level), level);
  const data = pool.data;
  const all = level.kind === "all";
  const editable = !!data && !!send && (all || data.own);
  const members = data?.members ?? [];
  // In use: the account a new Do of size M goes to where room kept moves it (AFK-12491), else the pick.
  const inUse = data?.room?.accountId ?? data?.pick.accountId;

  // The pool is written whole, so while one write is out the card reads Saving… and its controls lock (AFK-4644).
  const [saving, setSaving] = useState(false);
  // A refused write reads above the pool's accounts (AFK-11246).
  const { failure, saying } = usePressFailure();
  async function save(next: { accountId: string; stopAt?: number | null }[] | null) {
    if (!send || saving) return;
    setSaving(true);
    try {
      const res = await saying("Could not change the pool", send<PoolPayload>({ body: { members: next } }));
      if (res.ok) pool.setData(res.data);
    } finally {
      setSaving(false);
    }
    holds.refresh();
  }
  const write = (m: PoolMemberPayload) => ({ accountId: m.accountId, stopAt: m.stopAt });

  // Only the accounts this level's client may use (AFK-3018).
  const missing = (data?.usable ?? [])
    .filter((a) => !members.some((m) => m.accountId === a.accountId))
    .map((a) => ({ id: a.accountId, name: a.name, provider: a.provider }));
  const label = all ? "Default pool" : "Model accounts";
  return (
    <Card
      id={all ? "default-pool" : "model-accounts"}
      section={label}
      label={data ? `${label} · ${saving ? "Saving…" : members.length}` : label}
      action={
        editable && !saving && missing.length > 0 ? (
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button variant="link" size="sm" className="text-xs" />}>
              <Plus />
              Add an account
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-80">
              <p className="px-2 py-1 text-2xs text-muted-foreground">Accounts not in this pool</p>
              {/* Beside the choices, never inside one (AFK-8508). */}
              {statusFailure && meters === null && <ReadFailed className="px-2 pb-1 text-2xs" failure={statusFailure} name="afk's status" />}
              {missing.map((a) => (
                <DropdownMenuItem key={a.id} className="items-start" onClick={() => save([...members.map(write), { accountId: a.id }])}>
                  {isPaidProvider(a.provider) ? <KeyRound className="mt-0.5" /> : <CreditCard className="mt-0.5" />}
                  <AddChoice account={a} unread={unread} limit={limitOf(a.id)} budget={budgetOf(a.id)} warning={warnings?.[a.id] ?? null} />
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : undefined
      }
    >
      {!data ? (
        <Loading failure={pool.failure} />
      ) : (
        <>
          {parent && (
            <div role="radiogroup" aria-label={`Where ${name}'s accounts come from`} className="flex flex-wrap gap-x-6 gap-y-1">
              <label className="relative flex min-h-11 items-center gap-2 text-sm lg:min-h-7">
                <input
                  type="radio"
                  name={`pool-${keyOf(level)}`}
                  className={CHOICE_INPUT}
                  checked={!data.own}
                  disabled={!send || saving}
                  onChange={() => save(null)}
                />
                <RadioDot />
                <span>
                  Same as {parent.name}
                  {up.data && up.data.members.length > 0 && (
                    <span className="text-muted-foreground"> · {andList(up.data.members.map((m) => m.name))}</span>
                  )}
                </span>
              </label>
              {/* Beside the choice, never inside its label: the parent's pool couldn't be read (AFK-9161). */}
              {up.failure !== null && (
                <ReadFailed
                  className="self-center text-xs"
                  failure={up.failure}
                  name={parent.level.kind === "all" ? "The default pool" : `${parent.name}'s pool`}
                />
              )}
              <label className="relative flex min-h-11 items-center gap-2 text-sm lg:min-h-7">
                <input
                  type="radio"
                  name={`pool-${keyOf(level)}`}
                  className={CHOICE_INPUT}
                  checked={data.own}
                  disabled={!send || saving}
                  // Its own pool starts as a copy of the one it used.
                  onChange={() => save(members.map(write))}
                />
                <RadioDot />
                <span>A pool of its own</span>
              </label>
            </div>
          )}
          {data.own && !data.inEffect && (
            <p className="flex items-start gap-1 text-xs text-warning">
              <TriangleAlert className="mt-0.5 size-3 shrink-0" />
              <span>Not in use yet: in {parent?.name ?? "the client"}&apos;s cell, products share the client&apos;s pool.</span>
            </p>
          )}
          <NewWork data={data} />
          <PressRefusal line={failure} />
          {/* One line for the card, not one a row or one in Add an account's menu: held, every row would say the same, and a menu holds no status line (AFK-8506). */}
          {warnings === null && <Loading failure={holds.failure} name="Who holds these accounts" className="text-xs" />}
          <ul className="flex flex-col">
            {members.map((m) => {
              const paid = isPaidProvider(m.provider);
              const account = accounts.data?.accounts.find((a) => a.id === m.accountId);
              const warning = warnings?.[m.accountId];
              return (
                <li key={m.accountId} className="flex flex-col gap-1.5 border-t border-border py-2.5 sm:flex-row sm:items-start sm:gap-4">
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <strong className="text-sm font-medium">{m.name}</strong>
                      <span className="text-xs text-muted-foreground">{PROVIDER_LABEL[m.provider]}</span>
                      <MemberPill m={m} inUse={data.inEffect && inUse === m.accountId} />
                    </div>
                    {paid ? <BudgetFigures budget={budgetOf(m.accountId)} /> : <WeekFigures m={m} limit={limitOf(m.accountId)} />}
                    {m.passed && m.passed.kind !== "ceiling" && !outOfUsage(m) && (
                      <p className="flex items-start gap-1 text-2xs text-warning">
                        <TriangleAlert className="mt-px size-3 shrink-0" />
                        <span>{m.passed.why}</span>
                      </p>
                    )}
                    {warning && m.passed?.kind !== "holder" && (
                      <p className="flex items-start gap-1 text-2xs text-warning">
                        <TriangleAlert className="mt-px size-3 shrink-0" />
                        <span>{warning}</span>
                      </p>
                    )}
                  </div>
                  {editable ? (
                    <div className="flex items-center justify-between gap-2 sm:justify-end">
                      {paid ? (
                        all && account ? (
                          <Button variant="outline" size="sm" onClick={() => setBudgeting(account)}>
                            Budgets…
                          </Button>
                        ) : (
                          <span className="text-xs text-muted-foreground">Stops at budgets</span>
                        )
                      ) : (
                        <StopAt m={m} onSave={(stopAt) => save(members.map((x) => (x.accountId === m.accountId ? { ...write(x), stopAt } : write(x))))} />
                      )}
                      {members.length > 1 && (
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label={`Remove ${m.name} from this pool`}
                          title="Remove from this pool"
                          className="text-muted-foreground"
                          disabled={saving}
                          focusableWhenDisabled
                          onClick={() => save(members.filter((x) => x.accountId !== m.accountId).map(write))}
                        >
                          <X />
                        </Button>
                      )}
                    </div>
                  ) : (
                    <span className="text-xs text-muted-foreground sm:text-right">
                      {paid ? "Stops at budgets" : m.stopAt !== null && m.stopAt < 100 ? `Stops at ${m.stopAt}%` : "No ceiling"}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
          <p className="border-t border-border pt-2 text-xs text-muted-foreground">
            {all ? (
              <>
                For every client and product without a pool of its own, and for anything under no client.
                Subscriptions and Kiro seats come first, the one whose usage resets soonest leading where the sessions
                already running on it leave room; a paid account is used only while no subscription or seat here is
                under its ceiling, and stops once it reaches a budget. Accounts are
                added in{" "}
                <Link href={accountsHref} className="underline underline-offset-2">
                  Model accounts
                </Link>
                .
              </>
            ) : data.own ? (
              <>
                New and revived sessions on {level.kind === "client" ? `${possessive(name)} products` : name} start on the
                account whose usage resets soonest where the sessions already running there leave room for them, and on
                the next account otherwise; where none has room, afk starts no Do until one does. A running session stays
                on its account. afk starts nothing on an account past its ceiling, so the rest is yours; a ceiling of 100%
                keeps none. Accounts are added in{" "}
                <Link href={accountsHref} className="underline underline-offset-2">
                  All clients › Model accounts
                </Link>
                .
              </>
            ) : (
              <>
                {name} uses the pool of {parent?.name}. Change it in{" "}
                <Link href={parent?.href ?? accountsHref} className="underline underline-offset-2">
                  {parent?.name} › Settings
                </Link>
                , or give {name} a pool of its own here.
              </>
            )}
          </p>
        </>
      )}
      {budgeting && (
        <BudgetsDialog
          account={budgeting}
          onClose={() => setBudgeting(null)}
          onSaved={(next) => {
            accounts.setData({ accounts: next });
            setBudgeting(null);
          }}
        />
      )}
    </Card>
  );
}

/**
 * The New work line where room kept moves a new Do of its size (AFK-12491):
 * none fits one, or a member ahead is passed over for its running sessions;
 * null where it reads as today.
 */
function roomLead(data: PoolPayload): { line: string; smaller: boolean } | null {
  const room = data.room;
  if (!room) return null;
  if (!room.accountId) return { line: `No account here has room for a new Do of size ${room.size}, so afk starts none until one has.`, smaller: true };
  // Where the room pick isn't the pick, the line names it, as the In use pill marks it.
  const moved = room.accountId !== data.pick.accountId || data.members.some((m) => m.running !== undefined);
  return moved ? { line: `A new Do of size ${room.size} goes to ${room.name}.`, smaller: false } : null;
}

/** Where new work goes now, and why the members ahead of it are passed over. */
function NewWork({ data }: { data: PoolPayload }) {
  useMinuteTick();
  if (!data.pick.accountId) {
    const back = data.pick.backAt ? ` The first comes back ${formatDistanceToNowStrict(new Date(data.pick.backAt), { addSuffix: true })}, at ${until(data.pick.backAt)}.` : "";
    return (
      <p className="text-sm">
        <b className="font-semibold">No account here has room, so new work can&apos;t start.</b>
        <span className="text-xs text-muted-foreground">{back}</span>
      </p>
    );
  }
  const why = data.inEffect ? data.members.flatMap((m) => passedWords(m) ?? []) : [];
  // Room kept for each account's running sessions (AFK-12491), said only where it moves a new Do of its size.
  const lead = data.inEffect ? roomLead(data) : null;
  if (lead) {
    return (
      <p className="text-sm">
        <b className="font-semibold">{lead.line}</b>
        <span className="text-xs text-muted-foreground">{[lead.smaller ? " Smaller work still starts." : "", why.length > 0 ? ` ${andList(why)}.` : ""].join("")}</span>
      </p>
    );
  }
  return (
    <p className="text-sm">
      <b className="font-semibold">New work goes to {data.pick.name}.</b>
      {why.length > 0 && <span className="text-xs text-muted-foreground"> {andList(why)}.</span>}
    </p>
  );
}

/** One account in the Add an account menu: its week or its budget, as its row would show it. */
function AddChoice({
  account,
  unread,
  limit,
  budget,
  warning,
}: {
  account: Pick<AccountWithClients, "id" | "name" | "provider">;
  /** Set while the status hasn't said: its figure reads Loading…, or is left out where it failed or is withheld (AFK-8508). */
  unread: MetersUnread | null;
  limit?: AccountLimitStatus | MetersUnread;
  budget?: AccountBudgetStatus;
  warning: string | null;
}) {
  const daily = budget?.periods.find((p) => p.period === "daily");
  const week = limit && !("unread" in limit) ? limit.week : undefined;
  return (
    <span className="flex min-w-0 flex-col">
      <span className="text-sm">
        {account.name} · {PROVIDER_LABEL[account.provider]}
      </span>
      {unread ? (
        unread.unread === "loading" && !unread.failure && <Loading inline className="text-2xs" />
      ) : (
      <span className="text-2xs text-muted-foreground">
        {isPaidProvider(account.provider) ? (
          <>
            {daily && daily.budgetUsd !== null
              ? `${formatSpendUsd(daily.spentUsd)} of the ${formatSpendUsd(daily.budgetUsd, "whole")} daily budget`
              : "No daily budget"}{" "}
            · used only while no subscription or seat here is under its ceiling
          </>
        ) : week?.uncapped ? (
          <>
            {uncappedFigure(week.uncapped)} this month · no cap · resets {format(new Date(week.resetsAt), "EEE d MMM, HH:mm")}
          </>
        ) : week && week.utilization !== null ? (
          <>
            {figureBeside(week.utilization)}% {account.provider === "kiro" ? "of the month's credits" : "of the week"} · resets{" "}
            {format(new Date(week.resetsAt), "EEE d MMM, HH:mm")}
          </>
        ) : (
          "No reading yet"
        )}
      </span>
      )}
      {warning && (
        <span className="flex items-start gap-1 text-2xs text-warning">
          <TriangleAlert className="mt-px size-3 shrink-0" />
          <span>{warning}</span>
        </span>
      )}
    </span>
  );
}

