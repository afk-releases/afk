"use client";

import { SiemExportCard } from "./SiemExportCard";
import { MetricsExportCard } from "./MetricsExportCard";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import AllConnectionsCard from "./AllConnectionsCard";
import { format } from "date-fns/format";
import { formatDistanceToNowStrict } from "date-fns/formatDistanceToNowStrict";
import { CircleCheck, Ellipsis, ExternalLink, KeyRound, Pencil, RotateCcw, SquareTerminal, Trash2, TriangleAlert, UserRound, Wallet } from "lucide-react";
import { type AccountBudgetStatus, type AccountLimitStatus } from "@/lib/domain/chrome-status";
import { accountAnchor, accountCredentialNoun, holdsSignIn, isPaidProvider, PROVIDER_LABEL, providerHasHolder, refuserOf, signInWaiting, type AccountWithClients, type TradeFault } from "@/lib/domain/clients";
import { type EffortLevel } from "@/lib/domain/effort";
import { ALTITUDE_JOBS, ROLE_LABEL, TODO_SESSION_MODES, type SessionJob } from "@/lib/domain/jobs";
import { type AltitudeJob } from "@/lib/domain/sessions";
import { useDetail } from "@/lib/client-data";
import { weekPace } from "@/lib/limit-share";
import { readAgoLine } from "@/lib/reading-age";
import { uncappedFigure } from "@/lib/spend-format";
import { kiroSeatLine } from "@/lib/kiro-seat-words";
import { providerStopNow } from "@/lib/provider-stop";
import { resetWords } from "@/lib/usage-limit";
import { effortLevelsOf, type ModelOption } from "@/lib/session-client";
import { Separator } from "@/components/ui/separator";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuInfo,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cantRemoveLine } from "@/lib/account-removal-words";
import RemoveAccountDialog from "./RemoveAccountDialog";
import AccountDialog, { type AccountDialogMode } from "./AccountDialog";
import { useMay } from "./SightProvider";
import { HolderDialog, HolderLine } from "./AccountHolder";
import { SignInAgainDialog } from "./KiroSignIn";
import { useYou } from "./you-context";
import BudgetsDialog, { budgetTone } from "./BudgetsDialog";
import ResetsDialog from "./ResetsDialog";
import { resetsLine } from "@/lib/account-resets";
import { formatSpendUsd } from "@/lib/spend-figures";
import type { PeoplePayload } from "@/lib/people-view";
import ModelsCard from "./ModelsCard";
import PoolCard from "./PoolCard";
import { effortLabel, ModelPicker, NO_MODEL_LABEL } from "./SessionChrome";
import { ReleasePanel, ReleasePhaseTag, useRelease } from "./ReleaseControl";
import { modeLabel } from "./todo-modes";
import Loading from "./Loading";
import { useStatusFailure } from "./useStatusFailure";
import { useAccountMeters } from "./useAccountMeters";
import { useMinuteTick } from "./windowed";
import Card, { OnlyAdminAllSees } from "./SettingsCard";
import MacsCard from "./MacsCard";
import AppsAndIntegrationsCard from "./AppsAndIntegrationsCard";
import CellsCard, { SharesCard } from "./CellsCard";
import { useReadsAtAll } from "./useWrite";
import { PeopleCard, ProviderGroupsCard } from "./PeopleCards";
import { ApprovalsNeededCard, SignInCard } from "./ApprovalsCards";
import { RecordRetentionCard } from "./RecordRetentionCard";
import { DocPurgeCard } from "./DocPurgeCard";
import { MovedFilesCard } from "./MovedFilesCard";
import { KillSwitchCard } from "./KillSwitchCard";
import { ReviveHoldCard } from "./ReviveHoldCard";
import { useSettingsScope } from "./SettingsScope";
import { settingsHref } from "@/lib/scope";
import { ClickOpsCard } from "./ClickOpsCard";

/**
 * Settings at All clients (AFK-980): afk itself — Version, Claude accounts,
 * Models, Sessions, the provider's groups (on a hub) and People (AFK-1037),
 * Cells, Macs, Apps and integrations (AFK-9812) and Connections, in that order. It is
 * `/settings`, and the All clients tab above a client or a product.
 *
 * The Models card (`ModelsCard`, shared with a client's and a product's
 * Settings since AFK-982): what every session runs on, and what each job
 * runs on instead, unless a client or a product sets its own.
 *
 * First, the version (AFK-159): the release panel the status bar's
 * version string opens, as a card. On a phone, which shows no version string,
 * this card is the only place it is — More's Settings row and the All
 * clients tab carry its dot.
 *
 * Below the models, the kill switch, then the cells (AFK-1188): each
 * one's ceiling and pause, and the clients' shares of it. The local cell's
 * ceiling is read off the chrome's status poll and written by the same
 * stepper the status bar carries.
 *
 * Above the models, the Claude accounts (AFK-428): the subscriptions sessions run
 * on, one per client or the default for the rest. Each row names every
 * client it serves, each a link to where that client picks it, and whether
 * Claude last refused its token. Its own read,
 * polled, because a refusal can arrive while the page is open. A row whose
 * account has reported a usage window carries its 7-day percentage as a
 * headline, with the 5-hour window beside it (AFK-914), off the status bar's
 * poll: the one place outside the meter that shows a share of a limit.
 *
 * Whether this device is notified when a session needs you belongs to you,
 * not the platform, so it is in the user menu (AFK-978), not here.
 */

export default function AllClientsSettings() {
  const release = useRelease();
  return (
    <>
      {release && (
        <Card id="version" label="Version" action={<ReleasePhaseTag release={release} />}>
          <ReleasePanel framing="card" />
        </Card>
      )}

      {/* All clients' own pool (AFK-2757), for every level without one. */}
      <DefaultPoolCard />

      <AccountsCard />

      <ModelsCard level={{ kind: "all" }} />

      {/* One act that stops the whole line, and its drill (AFK-1062). */}
      <KillSwitchCard />
      {/* A restored board's held revives (AFK-3342), shown only while held. */}
      <ReviveHoldCard />

      {/* Where Dos run, each cell's ceiling and pause (AFK-811, AFK-1188),
          and how a full cell's slots split between its clients. */}
      <CellsCard />
      <SharesCard />

      {/* Roles at a scope (AFK-1037): a hub's provider groups, and everyone. */}
      <SignInCard />
      <ProviderGroupsCard />
      <PeopleCard scopeKey="all" />
      <ApprovalsNeededCard scopeKey="all" name="All clients" />
      {/* Whether a person's approval has afk do a click op (AFK-10220). */}
      <ClickOpsCard />

      {/* How long the record is kept (AFK-1063). */}
      <RecordRetentionCard />
      {/* A deleted document's versions, removed for good (AFK-6802). */}
      <DocPurgeCard />
      {/* The secret files the move into OpenBao left, deleted by an Admin's press (AFK-10955). */}
      <MovedFilesCard />
      <SiemExportCard url="/api/siem-export" name="All clients" scopeLabel="the record that belongs to no client (and every client's, while this installation serves one)" />
      {/* afk's own health, to the installation's monitoring (AFK-2223). */}
      <MetricsExportCard />

      {/* The Mac pool (AFK-646). */}
      <MacsCard />

      {/* What afk signs in with (AFK-9817, AFK-9812): afk's GitHub Apps and its integration on Vercel (AFK-6275). */}
      <AppsAndIntegrationsCard />

      {/* Every client's connections, read-only (AFK-9810). */}
      <AllConnectionsCard />
    </>
  );
}

/**
 * The Claude accounts (AFK-428, AFK-839). Every session and classifier call
 * runs on one of these, and each row says its provider and which levels'
 * pools hold it (AFK-2757). There is no delete: an account a pool holds
 * would need somewhere to move it to, and nothing yet needs one gone.
 */
/**
 * A button among words: a control wherever it sits, so below `lg` its box is
 * 44pt around its words, whatever they are, and a negative margin keeps the
 * line (AFK-2089).
 */
const IN_WORDS = "-my-3 inline-flex min-h-11 min-w-11 items-center justify-center underline underline-offset-2 lg:my-0 lg:inline lg:min-h-0 lg:min-w-0";

export function AccountsCard() {
  const { data, setData, failure } = useDetail<{ accounts: AccountWithClients[] }>("/api/accounts");
  const [dialog, setDialog] = useState<AccountDialogMode | null>(null);
  const [holding, setHolding] = useState<AccountWithClients | null>(null);
  const [budgeting, setBudgeting] = useState<AccountWithClients | null>(null);
  const [resetting, setResetting] = useState<AccountWithClients | null>(null);
  const [signingIn, setSigningIn] = useState<AccountWithClients | null>(null);
  const [removing, setRemoving] = useState<AccountWithClients | null>(null);
  // Only its holder signs in to an account that runs on a sign-in (AFK-8027).
  const you = useYou();
  // Only a hub names holders: a Mac's one person holds every subscription.
  const hub = useDetail<PeoplePayload>("/api/people?scope=all").data?.hub ?? false;
  // How an account's sessions reach afk's tools is an Admin at All clients' to change (AFK-7507).
  const adminAll = useMay("adminAll", { kind: "all" });

  const accounts = data?.accounts ?? null;
  // The meter's own read (AFK-429): an account that has reported a window is
  // a subscription, and the only kind with a percentage to show (AFK-914).
  // A paid account's money (AFK-840): what each budget period has spent.
  // Null until the status answers, and none for a reader it sends none (AFK-8508).
  const meters = useAccountMeters();
  const statusFailure = useStatusFailure();
  return (
    <Card
      id="model-accounts"
      section="Model accounts"
      label={accounts ? `Model accounts · ${accounts.length}` : "Model accounts"}
      action={
        <Button variant="link" size="sm" className="text-xs" onClick={() => setDialog({ kind: "add" })}>
          + Account
        </Button>
      }
    >
      <p className="text-xs text-muted-foreground">
        What each client&apos;s sessions run their models on: a Claude
        subscription, a Kiro seat, or a provider that bills per token. Pools
        are made from these at each level&apos;s Settings.
      </p>
      {!accounts ? (
        <Loading failure={failure} />
      ) : (
        accounts.map((account) => (
          <AccountRow
            key={account.id}
            account={account}
            limit={meters && meters !== "withheld" ? meters.limits.get(account.id) : undefined}
            budget={meters === null ? { failure: statusFailure } : meters === "withheld" ? "withheld" : meters.budgets.get(account.id)}
            onRename={() => setDialog({ kind: "rename", account })}
            onReplace={() => setDialog({ kind: "token", account })}
            onSignIn={holdsSignIn(account) && !!you?.id && account.holder?.id === you.id ? () => setSigningIn(account) : undefined}
            onCheck={() => setDialog({ kind: "check", account })}
            onHolder={hub && providerHasHolder(account.provider) ? () => setHolding(account) : undefined}
            onBudgets={isPaidProvider(account.provider) ? () => setBudgeting(account) : undefined}
            onResets={account.provider === "subscription" ? () => setResetting(account) : undefined}
            onTools={adminAll ? () => setDialog({ kind: "tools", account }) : undefined}
            // Removing an account is an Admin at All clients' (AFK-8556), offered only while nothing uses it.
            onRemove={adminAll && account.uses && !cantRemoveLine(account.uses) ? () => setRemoving(account) : undefined}
            cantRemove={adminAll ? cantRemoveLine(account.uses) : null}
          />
        ))
      )}
      {budgeting && (
        <BudgetsDialog
          account={budgeting}
          onClose={() => setBudgeting(null)}
          onSaved={(next) => {
            setData({ accounts: next });
            setBudgeting(null);
          }}
        />
      )}
      {resetting && (
        <ResetsDialog
          account={resetting}
          onClose={() => setResetting(null)}
          onSaved={(next) => {
            setData({ accounts: next });
            setResetting(null);
          }}
        />
      )}
      {removing && (
        <RemoveAccountDialog
          account={removing}
          onClose={() => setRemoving(null)}
          onSaved={(next) => {
            setData({ accounts: next });
            setRemoving(null);
          }}
        />
      )}
      {signingIn && (
        <SignInAgainDialog
          account={signingIn}
          onClose={() => setSigningIn(null)}
          onSaved={(next) => {
            setData({ accounts: next });
            setSigningIn(null);
          }}
        />
      )}
      {holding && (
        <HolderDialog
          account={holding}
          onClose={() => setHolding(null)}
          onSaved={(next) => {
            setData({ accounts: next });
            setHolding(null);
          }}
        />
      )}
      {dialog && (
        <AccountDialog
          mode={dialog}
          onClose={() => setDialog(null)}
          onSaved={(next) => {
            setData({ accounts: next });
            setDialog(null);
          }}
          onChanged={(next) => setData({ accounts: next })}
        />
      )}
    </Card>
  );
}

/**
 * An account its provider stopped on money (AFK-840), while the stop stands:
 * one whose words name when access comes back has lifted once that time
 * passes, and says when work resumes until then (AFK-11829).
 */
function ProviderStopLine({ account, onCheck }: { account: AccountWithClients; onCheck: () => void }) {
  const providerStop = providerStopNow(account.providerStop, Date.now());
  if (!providerStop) return null;
  return (
    <p className="flex items-start gap-1 text-2xs text-warning">
      <TriangleAlert className="mt-px size-3 shrink-0" />
      <span>
        {refuserOf(account.provider)} stopped this account{" "}
        {formatDistanceToNowStrict(new Date(providerStop.at), { addSuffix: true })}: {providerStop.reason}{" "}
        {providerStop.until
          ? `Work for clients on it resumes at ${resetWords(providerStop.until)}, or sooner once it’s raised there and a `
          : "Work for clients on it stays paused until it’s raised there and a "}
        <button type="button" className={IN_WORDS} onClick={onCheck}>
          Check
        </button>{" "}
        passes.
      </span>
    </p>
  );
}

function AccountRow({
  account,
  limit,
  onRename,
  onReplace,
  onCheck,
  onHolder,
  onBudgets,
  onResets,
  onTools,
  onSignIn,
  onRemove,
  cantRemove,
  budget,
}: {
  account: AccountWithClients;
  /** The account's usage windows, where it has reported any. */
  limit?: AccountLimitStatus;
  /** A paid account's budgets and their spend (AFK-840); `failure` while the status hasn't answered, and `"withheld"` where it sends this reader none (AFK-8508). */
  budget?: BudgetRead;
  /** Set a paid account's budgets (AFK-840). */
  onBudgets?: () => void;
  /** Record a Claude subscription's resets in hand (AFK-10638). */
  onResets?: () => void;
  onRename: () => void;
  onReplace: () => void;
  onCheck: () => void;
  /** Change a subscription's holder (AFK-1053), on a hub. */
  onHolder?: () => void;
  /** Change how its sessions reach afk's tools (AFK-7507): an Admin at All clients' alone. */
  onTools?: () => void;
  /** Sign in again, on an account that runs on a sign-in (AFK-8027): its holder's alone. */
  onSignIn?: () => void;
  /** Remove the account (AFK-8556): an Admin at All clients', while nothing uses it. */
  onRemove?: () => void;
  /** What keeps it from being removed, said in place of Remove, where something does. */
  cantRemove?: string | null;
}) {
  const noun = accountCredentialNoun(account);
  const signIn = holdsSignIn(account);
  // A sign-in Identity Center ended, or one the renewal couldn't renew (AFK-8032), as `credentialStop` orders them.
  const mark = signIn && !account.credentialUnreadable ? account.providerSettings.signIn : undefined;
  const ended = mark?.endedAt ?? null;
  const fault = ended ? null : (mark?.fault ?? null);
  const trade = tradeShown(account, ended, fault);
  // The holder's own press, and plain words for anyone else (the UX standard's Settings part).
  const signsInAgain = onSignIn ? (
    <button type="button" className={IN_WORDS} onClick={onSignIn}>
      signs in again
    </button>
  ) : (
    "signs in again"
  );
  return (
    // Its own anchor, which the credential item of the Inbox lands on (AFK-8032).
    <div id={accountAnchor(account.id)}>
      <div className="flex min-h-8 items-center gap-2.5">
        <span className="min-w-0 truncate text-sm">{account.name}</span>
        <span className="ml-auto shrink-0 text-xs text-muted-foreground">{PROVIDER_LABEL[account.provider]}</span>
        <span>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  title={`More for ${account.name}`}
                  aria-label={`More for ${account.name}`}
                  data-usage="More for an account"
                  className="shrink-0 text-muted-foreground data-popup-open:bg-muted data-popup-open:text-foreground"
                />
              }
            >
              <Ellipsis />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={onRename}>
                <Pencil />
                Rename
              </DropdownMenuItem>
              {/* A sign-in is never pasted: its holder alone signs in again (AFK-8027). */}
              {signIn ? (
                onSignIn && (
                  <DropdownMenuItem onClick={onSignIn}>
                    <KeyRound />
                    Sign in again…
                  </DropdownMenuItem>
                )
              ) : (
                <DropdownMenuItem onClick={onReplace}>
                  <KeyRound />
                  Replace {noun}
                </DropdownMenuItem>
              )}
              {onBudgets && (
                <DropdownMenuItem onClick={onBudgets}>
                  <Wallet />
                  Budgets…
                </DropdownMenuItem>
              )}
              {onResets && (
                <DropdownMenuItem onClick={onResets}>
                  <RotateCcw />
                  Resets…
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onClick={onCheck}>
                <CircleCheck />
                Check
              </DropdownMenuItem>
              {onHolder && (
                <DropdownMenuItem onClick={onHolder}>
                  <UserRound />
                  Change holder…
                </DropdownMenuItem>
              )}
              {onTools && (
                <DropdownMenuItem onClick={onTools}>
                  <SquareTerminal />
                  Tools…
                </DropdownMenuItem>
              )}
              {(onRemove || cantRemove) && <DropdownMenuSeparator />}
              {onRemove && (
                <DropdownMenuItem variant="destructive" onClick={onRemove}>
                  <Trash2 />
                  Remove…
                </DropdownMenuItem>
              )}
              {!onRemove && cantRemove && <DropdownMenuInfo className="max-w-64 text-pretty">{cantRemove}</DropdownMenuInfo>}
            </DropdownMenuContent>
          </DropdownMenu>
        </span>
      </div>
      <HolderLine account={account} />
      {account.holder && signInWaiting(account) && (
        <p className="flex items-start gap-1 text-2xs text-warning">
          <TriangleAlert className="mt-px size-3 shrink-0" />
          <span>Waiting for {account.holder.name} to sign in. Work on it can&rsquo;t start until they do.</span>
        </p>
      )}
      {account.toolsByCommand && <p className="text-2xs text-muted-foreground">Sessions reach afk&apos;s tools as a shell command</p>}
      <Serves account={account} />
      {limit?.week && <AccountWindows limit={limit} />}
      <ResetsLine account={account} weekResetsAt={limit?.week?.resetsAt ?? null} />
      {isPaidProvider(account.provider) && <AccountBudgetsLine account={account} budget={budget} onBudgets={onBudgets} />}
      <ProviderStopLine account={account} onCheck={onCheck} />
      {account.credentialUnreadable && (
        <p className="flex items-start gap-1 text-2xs text-warning">
          <TriangleAlert className="mt-px size-3 shrink-0" />
          <span>
            afk couldn&rsquo;t read this {noun}{" "}
            {formatDistanceToNowStrict(new Date(account.credentialUnreadable.at), { addSuffix: true })}. Work for clients
            on it stays paused until {signIn ? (account.holder?.name ?? "its holder") : "you"}{" "}
            {signIn ? (
              onSignIn ? (
                <button type="button" className={IN_WORDS} onClick={onSignIn}>
                  signs in again
                </button>
              ) : (
                "signs in again"
              )
            ) : (
              <button type="button" className={IN_WORDS} onClick={onReplace}>
                paste one
              </button>
            )}
            .
          </span>
        </p>
      )}
      {ended && (
        <p className="flex items-start gap-1 text-2xs text-warning">
          <TriangleAlert className="mt-px size-3 shrink-0" />
          <span>
            Identity Center ended this sign-in {formatDistanceToNowStrict(new Date(ended), { addSuffix: true })}. Work for clients on it
            stays paused until {account.holder?.name ?? "its holder"} {signsInAgain}.
          </span>
        </p>
      )}
      {fault && (
        <p className="flex items-start gap-1 text-2xs text-warning">
          <TriangleAlert className="mt-px size-3 shrink-0" />
          <span>
            afk couldn&rsquo;t renew this sign-in {formatDistanceToNowStrict(new Date(fault.at), { addSuffix: true })}: {fault.why}. Work for
            clients on it stays paused until a renewal works, every ten minutes, or a{" "}
            <button type="button" className={IN_WORDS} onClick={onCheck}>
              Check
            </button>{" "}
            passes.
          </span>
        </p>
      )}
      <TradeLine trade={trade} />
      {refusalShown(account, ended, fault, trade) && <RefusalLine account={account} noun={noun} signsInAgain={signIn ? signsInAgain : null} onReplace={onReplace} onCheck={onCheck} />}
    </div>
  );
}

/**
 * A Roles Anywhere trade failing in a cell (AFK-15210), where no unreadable
 * credential, ended sign-in or renewal's defect is said first, as
 * `credentialStop` orders them; a refusal is said only where none is.
 */
function tradeShown(account: AccountWithClients, ended: string | null, fault: unknown): TradeFault | null {
  return saidBeforeTrade(account, ended, fault) ? null : (account.gatewayTrade ?? null);
}

/** Whether an unreadable credential, an ended sign-in or a renewal's defect is said, each ahead of a failing trade and a refusal. */
const saidBeforeTrade = (account: AccountWithClients, ended: string | null, fault: unknown): boolean => [account.credentialUnreadable, ended, fault].some(Boolean);

/** Whether the row says its provider refused the credential: only where no stop `credentialStop` says first is said (AFK-15210). */
function refusalShown(account: AccountWithClients, ended: string | null, fault: unknown, trade: TradeFault | null): boolean {
  return [account.tokenRefusedAt && !trade, !saidBeforeTrade(account, ended, fault)].every(Boolean);
}

/** A refused credential's line: who refused it when, and that work waits for a fresh one, a sign-in again, or a Check that passes. */
function RefusalLine({ account, noun, signsInAgain, onReplace, onCheck }: { account: AccountWithClients; noun: string; signsInAgain: ReactNode | null; onReplace: () => void; onCheck: () => void }) {
  const fix = signsInAgain ? (
    <>
      {account.holder?.name ?? "its holder"} {signsInAgain}
    </>
  ) : (
    <>
      you{" "}
      <button type="button" className={IN_WORDS} onClick={onReplace}>
        replace the {noun}
      </button>
    </>
  );
  return (
    <p className="flex items-start gap-1 text-2xs text-warning">
      <TriangleAlert className="mt-px size-3 shrink-0" />
      <span>
        {refuserOf(account.provider)} refused this {noun}{" "}
        {formatDistanceToNowStrict(new Date(account.tokenRefusedAt!), { addSuffix: true })}. Work for clients on it stays paused until {fix}{" "}
        or a{" "}
        <button type="button" className={IN_WORDS} onClick={onCheck}>
          Check
        </button>{" "}
        passes.
      </span>
    </p>
  );
}

/** A failing trade's line, in the renewal's form: the cell, when it began failing, the agent's words, and what waits until when. */
function TradeLine({ trade }: { trade: TradeFault | null }) {
  if (!trade) return null;
  return (
    <p className="flex items-start gap-1 text-2xs text-warning">
      <TriangleAlert className="mt-px size-3 shrink-0" />
      <span>
        The gateway in {trade.cell} began failing to get AWS credentials for this account{" "}
        {formatDistanceToNowStrict(new Date(trade.since), { addSuffix: true })}: {trade.why}. Work for clients on it in {trade.cell}{" "}
        stays paused until a trade there works, tried every two minutes.
      </span>
    </p>
  );
}

/** A subscription's resets in hand (AFK-10638), as a muted line under its usage, or nothing while it holds none. */
function ResetsLine({ account, weekResetsAt }: { account: AccountWithClients; weekResetsAt: string | null }) {
  useMinuteTick();
  const line = resetsLine(account, weekResetsAt, Date.now());
  return line ? <p className="text-2xs text-muted-foreground">{line}</p> : null;
}

/**
 * Every level whose own pool holds an account (AFK-2757): All clients, each
 * client and each product, each a link to that level's pool in its
 * Settings, as a tab under the scope you are at where it is one.
 */
export function Serves({ account }: { account: AccountWithClients }) {
  const scope = useSettingsScope();
  const clientHref = (c: { id: string; slug: string }) =>
    (scope.kind === "client" && scope.id === c.id) || (scope.kind === "product" && scope.clientId === c.id)
      ? settingsHref(scope, "client", "model-accounts")
      : `/c/${encodeURIComponent(c.slug)}/settings#model-accounts`;
  const productHref = (p: { id: string; slug: string }) =>
    scope.kind === "product" && scope.id === p.id
      ? settingsHref(scope, "product", "model-accounts")
      : `/p/${encodeURIComponent(p.slug)}/settings#model-accounts`;
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  const levels = [
    ...(account.isDefault ? [{ key: "all", name: "All clients", href: settingsHref(scope, "all", "default-pool") }] : []),
    ...[...account.clients].sort(byName).map((c) => ({ key: `client:${c.id}`, name: c.name, href: clientHref(c) })),
    ...[...account.products].sort(byName).map((p) => ({ key: `product:${p.id}`, name: p.name, href: productHref(p) })),
  ];
  if (levels.length === 0) return <p className="text-2xs text-muted-foreground">In no pool yet</p>;
  return (
    <p className="text-2xs text-muted-foreground">
      {levels.length === 1 ? "In the pool of " : "In the pools of "}
      {levels.map((l, i) => (
        <Fragment key={l.key}>
          {i > 0 && (i === levels.length - 1 ? " and " : ", ")}
          <Link href={l.href} className="underline underline-offset-2 hover:text-foreground">
            {l.name}
          </Link>
        </Fragment>
      ))}
    </p>
  );
}

/** All clients' Default pool (AFK-2757): the pool editor at the top level. */
function DefaultPoolCard() {
  const scope = useSettingsScope();
  return <PoolCard level={{ kind: "all" }} name="All clients" accountsHref={settingsHref(scope, "all", "model-accounts")} />;
}

const TONE_TEXT = { neutral: "text-foreground", warning: "text-warning", destructive: "text-destructive" };

/** A paid account's budgets as the status reads them: still on its way (with why its first read failed, if it did), sent to nobody but an Admin at All clients, or read (AFK-8508). */
type BudgetRead = AccountBudgetStatus | { failure: string | null } | "withheld";

/**
 * A paid account's budgets on its row (AFK-840), as the canvas draws them:
 * each period set, its spend of its budget, coloured as the meter is.
 * Before the status answers it reads Loading…, and for a reader the status
 * sends no budgets it draws nothing, never *No budgets set* (AFK-8508).
 */
function AccountBudgetsLine({
  account,
  budget,
  onBudgets,
}: {
  account: AccountWithClients;
  budget?: BudgetRead;
  onBudgets?: () => void;
}) {
  if (budget === "withheld") return null;
  if (budget && "failure" in budget) return <Loading className="text-2xs" failure={budget.failure} name="afk's status" />;
  const set = (budget?.periods ?? []).filter((p) => p.budgetUsd !== null);
  if (set.length === 0) {
    return (
      <p className="text-2xs text-muted-foreground">
        No budgets set
        {onBudgets && (
          <>
            {" · "}
            <button type="button" className={`${IN_WORDS} hover:text-foreground`} onClick={onBudgets}>
              set one
            </button>
          </>
        )}
      </p>
    );
  }
  return (
    <p className="flex flex-wrap gap-x-4 text-xs text-muted-foreground" aria-label={`${account.name}'s budgets`}>
      {set.map((p) => (
        <span key={p.period}>
          {p.label}{" "}
          <span className={`font-medium ${TONE_TEXT[budgetTone(p.spentUsd, p.budgetUsd)]}`}>{formatSpendUsd(p.spentUsd, p.spentUsd < 100 ? "cents" : "whole")}</span> of{" "}
          {formatSpendUsd(p.budgetUsd!, "whole")}
        </span>
      ))}
    </p>
  );
}

/**
 * A Kiro seat's plan, overage and credits left beside its allowance
 * (AFK-10905), under its credits line, as its newest reading this month
 * said them; nothing where the reading names none of them.
 */
export function SeatLine({ limit }: { limit: AccountLimitStatus }) {
  useMinuteTick();
  const line = kiroSeatLine(limit.week?.seat, Date.now());
  return line ? <p className="text-xs text-pretty break-words text-muted-foreground">{line}</p> : null;
}

/**
 * A subscription account's headline (AFK-914): how much of its 7-day window
 * is used, its pace and when it resets, coloured by pace as the meter is
 * (AFK-1024), with the 5-hour window beside it. `≈` marks a week with no
 * reading since it reset, estimated from the ledger as the meter does, and
 * a reading over 15 minutes old says how old it is, as the meter's card does
 * (AFK-2692). A Kiro seat's line follows it (AFK-10905).
 */
export function AccountWindows({ limit }: { limit: AccountLimitStatus }) {
  useMinuteTick();
  const week = limit.week!;
  const { percent, pace, tone } = weekPace(week, Date.now());
  const resets = new Date(week.resetsAt);
  const five = limit.fiveHour;
  const age = week.stale ? null : readAgoLine(week.readAt, Date.now());
  return (
    <>
      <div className="mt-1 flex flex-wrap items-baseline gap-x-4 gap-y-1" aria-label={`${limit.accountName}'s usage`}>
        <span className="flex items-baseline gap-1.5">
          {week.uncapped ? (
            // A Kiro seat with no cap (AFK-7193): its credits used, as Kiro's own /usage shows it, never a share of 999,999.
            <span className="text-xl font-semibold tracking-tight">{uncappedFigure(week.uncapped)}</span>
          ) : (
            <span className={`text-xl font-semibold tracking-tight ${TONE_TEXT[tone]}`}>
              {week.stale ? "≈ " : ""}
              {percent}%
            </span>
          )}
          <span className="text-xs text-muted-foreground">
            {week.uncapped
              ? `this month · no cap · resets ${format(resets, "EEE d MMM, HH:mm")}`
              : limit.provider === "kiro"
              ? // A Kiro seat's month of credits (AFK-6742): its share and its reset, the pace on its gauge.
                `of the month's credits · resets ${format(resets, "EEE d MMM, HH:mm")}`
              : `of the week · pace ${pace}% · resets ${format(resets, "EEE d MMM, HH:mm")} · in ${formatDistanceToNowStrict(resets)}`}
            {limit.startsWait ? " · new starts wait" : ""}
            {age ? ` · ${age}` : ""}
          </span>
        </span>
        {five && five.utilization !== null && (
          <span className="text-xs text-muted-foreground">
            <span className="font-medium text-foreground">{Math.round(five.utilization)}%</span> of 5 hours ·
            resets {format(new Date(five.resetsAt), "HH:mm")}
          </span>
        )}
      </div>
      <SeatLine limit={limit} />
    </>
  );
}

