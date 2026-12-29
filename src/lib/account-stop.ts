import type { BudgetPeriod } from "./budget-periods";
import type { CredentialWhy } from "./domain/activity";
import { accountCredentialNoun, holdsSignIn, refuserOf, type Account, type AccountProvider, type ProviderSettings, type TradeFault } from "./domain/clients";

export type { TradeFault };

/**
 * Why a Claude account holds its clients' work (AFK-840): its subscription's
 * seven-day window is full (AFK-342, AFK-429), a paid account's budget for a
 * period is spent, its provider refused on money, or since AFK-1983 its
 * credential can't be read or was refused, so every start on it would fail;
 * and since AFK-8032 a Kiro sign-in that Identity Center ended, or that the
 * renewal couldn't renew once its hour's token had lapsed; and since
 * AFK-15210 a Bedrock account whose Roles Anywhere trade fails in a cell
 * whose gateway holds no live hour for it (`trade`), which holds its work
 * in that cell alone. Pure and in the
 * browser's bundle: the sweep reads which, and the card, the Overview and
 * the push say it in these words.
 */
export type AccountStop =
  | { kind: "window" }
  | { kind: "budget"; period: BudgetPeriod; resetsAt: string; resets: string }
  | { kind: "provider"; reason: string; lifts?: string }
  | { kind: "unreadable"; credential: Credential }
  | { kind: "signedOut"; holder: string }
  | { kind: "renewal"; why: string }
  | ({ kind: "trade" } & TradeFault)
  | { kind: "refused"; credential: Credential };


/** What a credential stop says of the credential: who refuses it, its noun, and whether it is a sign-in. */
export interface Credential {
  provider: AccountProvider;
  /** *key*, *token* or *sign-in* (`accountCredentialNoun`). */
  noun: string;
  signIn: boolean;
}

type CredentialFacts = Pick<Account, "provider"> & { providerSettings: Pick<ProviderSettings, "signIn"> };

export function credentialOf(account: CredentialFacts): Credential {
  return { provider: account.provider, noun: accountCredentialNoun(account), signIn: holdsSignIn(account) };
}

/**
 * The credential with its owner's name before it (AFK-8032): a Kiro
 * account's is "Kiro key" or "Kiro sign-in", every other's "Claude key" or
 * "Claude token", as they always read.
 */
export function credentialName(c: Credential): string {
  return `${c.provider === "kiro" ? "Kiro" : "Claude"} ${c.noun}`;
}

/** A full subscription window's line, as it read before AFK-840. */
export const WINDOW_STOP_LINE = "this account's weekly limit is reached";

/** A provider's stop, naming when it lifts where its words say (AFK-11829). */
function providerLine(accountName: string, stop: { reason: string; lifts?: string }): string {
  const lifts = stop.lifts ? ` until ${stop.lifts}` : "";
  return `${accountName}'s provider stopped it${lifts}: ${stop.reason}`;
}

/**
 * The queued line's reason, as the canvas reads it: "Northwind API's daily
 * budget is spent · resets at 00:00". A window keeps the words it had.
 */
export function accountStopLine(accountName: string, stop: AccountStop): string {
  switch (stop.kind) {
    case "window":
      return WINDOW_STOP_LINE;
    case "budget":
      return `${accountName}'s ${stop.period} budget is spent · resets ${stop.resets}`;
    case "provider":
      return providerLine(accountName, stop);
    case "unreadable":
      return `${accountName}'s ${credentialName(stop.credential)} can't be read · ${stop.credential.signIn ? "sign in again" : "paste one"} in Settings`;
    case "signedOut":
      return `${accountName} waits for ${stop.holder} to sign in again`;
    case "renewal":
      return `${accountName}'s sign-in couldn't be renewed: ${stop.why}`;
    case "trade":
      return `${accountName} waits on the gateway in ${stop.cell}, which can't get AWS credentials for it`;
    case "refused":
      return `${refuserOf(stop.credential.provider)} refused ${accountName}'s ${stop.credential.noun} · ${stop.credential.signIn ? "sign in again" : "paste a fresh one"} in Settings`;
  }
}

/**
 * Why an account's own credential holds its work (AFK-1983), or null: it
 * couldn't be read at a start, its sign-in ended or couldn't be renewed
 * (AFK-8032), a cell's gateway can't trade its Roles Anywhere certificate
 * (`trade`, AFK-15210, the caller's reading for the cell it asks about), or
 * its provider refused it. Unreadable is said first, since a credential that
 * can't be read was never sent; an ended sign-in before a refusal, which it
 * is the cause of; a failing trade before a refusal too, since a refusal of
 * a call the gateway couldn't sign says nothing of the credential. A sign-in
 * waiting for its holder (`signInWaiting`) is the holder rule's, not this.
 */
export function credentialStop(
  account: Pick<Account, "provider" | "credentialUnreadable" | "tokenRefusedAt" | "holder"> & CredentialFacts,
  trade?: TradeFault | null,
): AccountStop | null {
  const credential = credentialOf(account);
  if (account.credentialUnreadable) return { kind: "unreadable", credential };
  const mark = credential.signIn ? account.providerSettings.signIn : undefined;
  if (mark?.endedAt) return { kind: "signedOut", holder: account.holder?.name ?? "its holder" };
  if (mark?.fault) return { kind: "renewal", why: mark.fault.why };
  if (trade) return { kind: "trade", ...trade };
  if (account.tokenRefusedAt) return { kind: "refused", credential };
  return null;
}

/** When a trade began failing, as the Inbox's pane says it: "14:02 UTC on 24 Dec". */
function sinceWords(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const month = d.toLocaleString("en-GB", { month: "short", timeZone: "UTC" });
  return `${d.toISOString().slice(11, 16)} UTC on ${d.getUTCDate()} ${month}`;
}

/** A failing trade's Inbox item (AFK-15210), as its row, push, Audit entry and the SIEM say it. */
export function tradeSubject(accountName: string, fault: TradeFault): string {
  return `The gateway in ${fault.cell} can't get AWS credentials for ${accountName}`;
}

/**
 * A failing trade's pane (AFK-15210), a paragraph each: what is wrong, what
 * waits and how it clears, and the agent's words. Sent as an alert's body,
 * which every tab draws as written.
 */
export function tradeBody(accountName: string, fault: TradeFault): string[] {
  return [
    `The gateway in ${fault.cell} can't trade ${accountName}'s IAM Roles Anywhere certificate for AWS credentials, and has failed since ${sinceWords(fault.since)}, so nothing on it can start there. ` +
      `Clients' work on it in ${fault.cell} waits in place and starts by itself once a trade there works: the cell's agent tries every two minutes.`,
    fault.why,
  ];
}

/**
 * What an account's credential item says in its pane (AFK-1983), a paragraph
 * each: what is wrong, what waits and how to fix it, and the failed read's
 * or Identity Center's own words where there are any. A tab on the release
 * before draws these as an alert's body.
 */
export function credentialBody(accountName: string, credential: Credential, why: CredentialWhy, detail: string | null, holder: string | null = null): string[] {
  const { noun } = credential;
  const who = holder ?? "its holder";
  if (why === "signedOut") {
    return [
      `Identity Center ended ${holder ? `${holder}'s` : "the"} sign-in to ${accountName}, so nothing on it can start. ` +
        `Clients' work on it waits in place and starts by itself once ${who} signs in again in Settings › Model accounts.`,
    ];
  }
  if (why === "renewal") {
    return [
      `afk couldn't renew ${accountName}'s sign-in, so nothing on it can start. ` +
        `Clients' work on it waits in place and starts by itself at the next renewal that works, every ten minutes, or press Check in Settings › Model accounts.`,
      ...(detail ? [detail] : []),
    ];
  }
  const wrong =
    why === "unreadable"
      ? `afk couldn't read ${accountName}'s ${credentialName(credential)}, so nothing on it can start.`
      : `${refuserOf(credential.provider)} refused ${accountName}'s ${noun}, so nothing on it can start.`;
  const press = credential.signIn
    ? `${who} signs in again in Settings › Model accounts`
    : `paste ${why === "unreadable" ? "one" : "a fresh one"} in Settings › Model accounts, or press Check there if it's already fixed`;
  const fix = `Clients' work on it waits in place rather than failing todo by todo, and starts by itself once the ${noun} works: ${press}.`;
  return [`${wrong} ${fix}`, ...(detail ? [detail] : [])];
}

/** An account's credential item, as the Inbox row, its tab, its push, Audit and the SIEM say it (AFK-1983). */
export function credentialSubject(accountName: string, credential: Credential, why: CredentialWhy, holder: string | null = null): string {
  switch (why) {
    case "unreadable":
      return `${accountName}'s ${credentialName(credential)} can't be read`;
    case "refused":
      return `${refuserOf(credential.provider)} refused ${accountName}'s ${credential.noun}`;
    case "signedOut":
      return `${accountName} needs ${holder ?? "its holder"} to sign in again`;
    case "renewal":
      return `${accountName}'s sign-in couldn't be renewed`;
  }
}

/** The trail a credential item names its account by (AFK-8032): the provider's short name, "Kiro account". */
export function credentialTrail(provider: AccountProvider): string {
  return `${refuserOf(provider)} account`;
}
