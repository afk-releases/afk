import type { SDKAssistantMessageError } from "@anthropic-ai/claude-agent-sdk";
import { accountCredentialNoun, holdsSignIn, isPaidProvider, refuserOf, type AccountProvider, type ProviderSettings } from "./domain/clients";
import { regainAt } from "./provider-stop";
import { resetWords } from "./usage-limit";

/**
 * What the platform does when Claude.ai is down (AFK-96).
 *
 * The failure has a precise shape, and it is worth stating because it looks
 * like three different things from three different distances.
 *
 * The CLI retries **inside** a request on its own, announcing each attempt as
 * a `system/api_retry` message with an `attempt`, a `max_retries` and a
 * `retry_delay_ms`. Those are not this module's business — by the time they
 * are exhausted about a minute has gone by and the CLI gives up, emitting a
 * synthetic assistant message that carries an `error` kind and whose text is
 * the line you actually see:
 *
 *     API Error: 529 Overloaded. This is a server-side issue, usually
 *     temporary — try again in a moment.
 *
 * That message ends the turn. A `result` follows, and `LiveSession.pump` used
 * to do with it what it does with every other result: park on `idle` and buzz
 * your phone. Which is the whole defect — the session had not asked you
 * anything and had nothing to say, it just needed the same request made
 * again, and the only thing that would make it was you typing "Please
 * continue" into it.
 *
 * So the platform types it instead. This module is the policy: which failures
 * are worth typing it for, how often, and for how long.
 *
 * Pure, in the manner of `preambles.ts` — this imports one SDK type and the
 * domain's words for a provider, so the policy can be exercised over every
 * error kind the SDK defines without a database, a process or a clock.
 */

/**
 * The failures that fix themselves.
 *
 * `server_error` is the CLI's label for everything at or above 500, and it is
 * the one that actually fires: a real 529 driven through a real CLI reports
 * `error: "server_error"` with `api_error_status: 529`, **not** `overloaded`
 * (verified against 2.1.241 by pointing a session at a stub API that returns
 * 529). So both of the errors AFK-96 quotes arrive under this one kind, and
 * `overloaded` is carried anyway because the union offers it and a CLI that
 * starts using it must not silently stop being retried. `unknown` is the
 * fallback for a request that never got an HTTP response at all — a
 * connection reset, a timeout — which is the shape an outage takes from
 * behind a flaky network. The CLI gives it to some refusals too, a 400 among
 * them, so the status decides those first (`refusedStatus`, AFK-12823).
 *
 * Everything else the SDK can report is deliberately absent, and the absences
 * are the interesting half. `authentication_failed`, `oauth_org_not_allowed`,
 * `account_on_hold`, `verification_required`, `billing_error`,
 * `invalid_request`, `model_not_found` and `max_output_tokens` will all still
 * be true in four hours: retrying them would burn the budget to arrive at the
 * same stall, having hidden it from you for the whole afternoon.
 * `cloud_credential_error` joins them from the other direction — it is a
 * Bedrock/Vertex/Foundry credential failure, which a claude.ai subscription
 * cannot produce at all, and a credential that is wrong stays wrong. It
 * stamps its account refused, as `authentication_failed` does (AFK-839).
 * `rate_limit` is the near miss: on a subscription it is the account's
 * usage window, which clears at a reset the account's own readings name, not
 * on a minute's retry. So it is not retried here. The turn that meets it
 * stamps the account until the reset, and its session waits on the window
 * (`usage-limit.ts`, AFK-1230): you are told once, by the account's line in
 * the Inbox, and the ready sweep resumes each session it paused at the
 * reset. On a paid account a 429 is throttling and is retried, see
 * `isRetryableApiError` (AFK-840).
 *
 * A kind the installed CLI has learned and this list has not reads as
 * non-retryable, which is the safe direction: the session stalls and buzzes,
 * exactly as it did before AFK-96.
 */
export const RETRYABLE_API_ERRORS: ReadonlySet<SDKAssistantMessageError> = new Set([
  "server_error",
  "overloaded",
  "unknown",
]);

/**
 * Is this turn's failure one that waiting will fix?
 *
 * **On a paid account a 429 is throttling** (AFK-840). A subscription's
 * `rate_limit` is its usage window, which is a fact about the account and
 * stays non-retryable, above. A paid provider has no window: its 429 is a
 * request rate, and it clears on its own as `overloaded` does, so it is
 * retried with it. Unless it names a quota (`moneyRefusal`): that is not a
 * rate, waiting never clears it, and it is the account's signal instead.
 *
 * **Nor is any money refusal retried, whatever its kind** (AFK-1470). The
 * Console's workspace usage limit reaches the CLI as a 400 it labels
 * `unknown`, the kind a dropped connection gets, so a kind check alone
 * stamped the account and then typed "Please continue" into the same wall
 * every minute. The text decides first.
 */
export function isRetryableApiError(
  kind: string | null | undefined,
  turn: { paid?: boolean; text?: string | null; status?: number | null } = {},
): boolean {
  if (!kind) return false;
  if (moneyRefusal(!!turn.paid, kind, turn.text ?? "")) return false;
  if (refusedStatus(turn.status !== undefined ? turn.status : failureStatus(null, turn.text ?? ""))) return false;
  if (kind === "rate_limit") return !!turn.paid;
  return RETRYABLE_API_ERRORS.has(kind as SDKAssistantMessageError);
}

/**
 * Whether a status says the provider refused the request itself, which is
 * never retried, whatever its kind (AFK-12823).
 * A status from 400 to 499 says the request itself was refused, and the
 * retry sends the same conversation, so it meets the same refusal: Bedrock's
 * "400 invalid base64 image data" reaches the CLI labelled `unknown`, as
 * AFK-1470's usage limit did, and was retried every minute for four hours.
 * Two 4xx are waits: 408, a timeout, and 429, a paid account's throttling
 * (AFK-840), which `rate_limit` above decides.
 */
export function refusedStatus(status: number | null): boolean {
  return status !== null && status >= 400 && status <= 499 && status !== 408 && status !== 429;
}

/** The CLI's "API Error: 400 …" line, whose number is the response's status. */
const ERROR_STATUS = /API Error: (\d{3})\b/;

/**
 * The HTTP status a failed turn met: the result's `api_error_status` where
 * the CLI gave one, else the number on its "API Error: NNN" line. Null where
 * there was no response at all, a connection reset or a timeout.
 */
export function failureStatus(apiErrorStatus: unknown, text: string): number | null {
  if (typeof apiErrorStatus === "number") return apiErrorStatus;
  const m = ERROR_STATUS.exec(text);
  return m ? Number(m[1]) : null;
}

/** What a paid provider's refusal on money is (AFK-840): the push and the account's stamp say which. */
export interface MoneyRefusal {
  kind: "spend_limit" | "billing" | "quota";
  /** The provider's own words, trimmed: what the stamp and the push carry. */
  message: string;
}

/**
 * A quota a 429 names. Google Cloud's zero quota is "Quota exceeded for
 * aiplatform.googleapis.com/global_online_prediction_requests_per_base_model"
 * (AFK-841's probe), retried ten times over three minutes by the CLI and
 * never cleared by waiting; a provider's per-day token limit is the same kind.
 */
const QUOTA = /quota exceeded|exceeded (?:your |the )?(?:current )?quota|insufficient quota|tokens per day|per[- ]day (?:token )?limit|daily (?:token )?limit/i;

/**
 * A spend limit the payer set with the provider: the Console's workspace
 * usage limit, or AWS's `DenyBedrockUsage` once a project nears its limit
 * (which arrives as a 403, *Providers*' cost section).
 */
const SPEND_LIMIT = /usage limit|spend(?:ing)? limit|DenyBedrockUsage/i;

/**
 * Whether a paid account's failed turn is its provider refusing on money
 * (AFK-840), and which: a spend limit, a billing error ("Credit balance is
 * too low", AFK-838), or a 429 that names a quota (AFK-841). Such a turn
 * stamps the account and pushes once, rather than buzzing per session, and
 * is never retried. A subscription has none of these: null.
 */
export function moneyRefusal(paid: boolean, kind: string | null | undefined, text: string): MoneyRefusal | null {
  if (!paid || !kind) return null;
  const message = refusalMessage(text);
  if (SPEND_LIMIT.test(text)) return { kind: "spend_limit", message };
  if (kind === "billing_error") return { kind: "billing", message };
  if (kind === "rate_limit" && QUOTA.test(text)) return { kind: "quota", message };
  return null;
}

/**
 * A cell's egress gateway answering a model call itself (AFK-1888), rather
 * than passing it to the provider: every direct response it writes
 * (`cell-agent/gateway.mts`) carries a message starting `afk: `, which the
 * CLI quotes in its "API Error: 403 {…}" line. Such a refusal never reached
 * the provider, so it says nothing about the account's credential.
 */
const GATEWAY_ANSWER = /"message"\s*:\s*"afk: ([^"]+)"|API Error: \d{3} afk: (.+)$/m;

/** The gateway's own words, where the turn's error line is its answer, else null. */
export function gatewayAnswer(text: string): string | null {
  const m = GATEWAY_ANSWER.exec(text);
  return m ? (m[1] ?? m[2]).trim() : null;
}

/** The account a turn ran on, as its lines name its credential: a key, a token or a sign-in (AFK-10455). */
type TurnAccount = { name: string; provider: AccountProvider; providerSettings: Pick<ProviderSettings, "signIn"> };

/** The gateway's 403 where it holds no model route for the client (`gateway.mts`'s model listener). */
const NO_ROUTE = /no Claude account through the gateway/;

/**
 * The gateway's 401 where it refuses the session's own token (AFK-4197):
 * expired, or revoked under it. Every call from its pod meets it, so the
 * session ends rather than wait on a message the same token would fail.
 */
const NO_TOKEN = /no valid gateway token/;

/**
 * What a session says when its cell's gateway refused its model call
 * (AFK-1888): the cell, and that the account's credential was never sent.
 * Its 403 for a client it holds no route for is the one the ops manager
 * has seen most: a credential the gateway doesn't hold yet meets it as well
 * as a config that stopped applying (AFK-1887), and the cell agent's
 * `gateway:` lines say which. Any other refusal is quoted as the gateway
 * gave it; its access log reads `lua_response` for some and
 * `direct_response` for others, so neither is named.
 */
function gatewayLine(said: string, account: TurnAccount | null, cell: string | null): string {
  const where = cell ? `The gateway in ${cell}` : "This session's cell gateway";
  const agent = cell ? `${cell}'s cell agent` : "the cell agent";
  const whose = account ? `${account.name}'s ${accountCredentialNoun(account)}` : "the account's credential";
  const to = account ? ` to ${refuserOf(account.provider)}` : "";
  if (NO_ROUTE.test(said)) {
    return (
      `${where} refused this model call itself: it holds no Claude route for this client, so ${whose} was never sent${to}. ` +
      `An account given to this client in the last few minutes may not have reached the gateway yet: the cell agent takes a new ` +
      `credential up within a few minutes. Otherwise read ${agent}'s gateway: log lines, which say whether the gateway's config ` +
      `is applying. Then send a message to pick this up.`
    );
  }
  if (NO_TOKEN.test(said)) {
    return (
      `${where} refused this model call itself ("${said}"), so ${whose} was never sent${to}. ` +
      `Every call from this session's pod carries the same token, so afk parks the session now: a message or Revive ` +
      `starts it again in a fresh pod with a new token. Read ${agent}'s gateway: log lines for why it refused.`
    );
  }
  return (
    `${where} refused this model call itself ("${said}"), so ${whose} was never sent${to}. ` +
    `Read ${agent}'s gateway: log lines, then send a message to pick this up.`
  );
}

/** How a turn ended on an API error: the kind the CLI gave it and its "API Error: …" line. */
export interface TurnFailure {
  kind: SDKAssistantMessageError;
  text: string;
}

/**
 * What a turn's end means for its account and its session (AFK-2048): one
 * reading of the failure, where `noteAccountAuth` and `beginApiRetry` used to
 * read it apart and drifted once (AFK-1470).
 *
 * - `stamp`: what the account is marked with — its credential refused, a
 *   paid provider refusing on money (with `refusal`), a subscription's usage
 *   window — or `clear`, a turn that ran clearing all three; null for none.
 * - `retry`: whether the platform types "Please continue" in a minute.
 * - `line`: what the session says in its transcript, where it says anything.
 *   A usage window says its own, with the reset it reads (`noteUsageLimit`).
 */
export interface TurnFault {
  kind: SDKAssistantMessageError | null;
  /** The HTTP status the failure met (`failureStatus`), null where it got no response or the turn didn't fail. */
  status: number | null;
  stamp: "token_refused" | "money" | "usage_limit" | "clear" | null;
  refusal?: MoneyRefusal;
  retry: boolean;
  line: string | null;
  /** The gateway refused the session's own token (AFK-4197): the session parks as its turn ends. */
  parks?: "refused";
}

/**
 * Kiro's refusal once a seat's month is used up (AFK-8299): "You've reached
 * your monthly usage limit. Please return next month to continue building."
 * It reaches afk only as the words of the ACP error `session/prompt` answers
 * with, which the Kiro conversion carries in the result's `errors`: no code
 * comes with it, and the seat's own credits read can't see it on a seat with
 * no cap.
 */
const KIRO_MONTH_USED_UP = /reached your monthly usage limit/i;

/** Whether a failed Kiro turn's `errors` are the seat's month used up. */
export function kiroMonthUsedUp(errors: readonly string[] | undefined): boolean {
  return (errors ?? []).some((e) => KIRO_MONTH_USED_UP.test(e));
}

/**
 * Read a turn's end once. `failure` is the error the turn ended on, null for
 * any other end; `isError` the result's own flag; `errors` the result's own
 * error lines, which a Kiro turn's failure comes as; `account` the account
 * the session runs on, where it has one; `cell` the cell it runs in, by
 * name, which only a gateway's answer names; `turns` the result's own count
 * of turns; `status` the result's `api_error_status`, as the CLI gave it.
 */
export function turnFault(
  failure: TurnFailure | null,
  turn: { isError: boolean; errors?: readonly string[]; account: TurnAccount | null; cell?: string | null; turns?: number; status?: unknown },
): TurnFault {
  const kind = failure?.kind ?? null;
  const text = failure?.text ?? "";
  const { account } = turn;
  const paid = !!account && isPaidProvider(account.provider);
  const status = failure ? failureStatus(turn.status, text) : null;
  const retry = isRetryableApiError(kind, { paid, text, status });
  const none: TurnFault = { kind, status, stamp: null, retry, line: null };
  // A Kiro seat's month used up is its usage window, as a subscription's `rate_limit` is.
  if (account?.provider === "kiro" && turn.isError && kiroMonthUsedUp(turn.errors)) return { ...none, stamp: "usage_limit" };
  // A result of no turns reached no model (AFK-7651): a background task's
  // notice can end one just after a turn met its limit, and says nothing of the account.
  if (!failure) return turn.isError || !account || turn.turns === 0 ? none : { ...none, stamp: "clear" };
  // The gateway's own refusal (AFK-1888) is checked before the provider's:
  // its 403 reaches the CLI as `authentication_failed`, but no key was sent.
  // One it answers with a status that waits out (a 503 while it is given its
  // credential) is retried as any outage is.
  const said = gatewayAnswer(text);
  if (said && !retry) return { ...none, line: gatewayLine(said, account, turn.cell ?? null), ...(NO_TOKEN.test(said) ? { parks: "refused" as const } : {}) };
  const owned = account ? accountFault(none, account, paid, text) : null;
  if (owned) return owned;
  // Any other request the provider refused (AFK-12823), said whether or not
  // the session runs on an account of afk's, since it is not retried.
  if (refusedStatus(status)) return { ...none, line: refusedLine(status!, text, account) };
  return none;
}

/** What a failed turn stamps on the account it ran on, with the session's line, or null where it stamps nothing. */
function accountFault(none: TurnFault, account: TurnAccount, paid: boolean, text: string): TurnFault | null {
  const { kind } = none;
  // A cloud provider's refused credential arrives as
  // `cloud_credential_error` (AFK-839), and is the same signal.
  if (kind === "authentication_failed" || kind === "cloud_credential_error") {
    return {
      ...none,
      stamp: "token_refused",
      line:
        `${refuserOf(account.provider)} refused ${account.name}'s ${accountCredentialNoun(account)}. ` +
        `${holdsSignIn(account) ? "Sign in again in" : "Paste a fresh one into"} Settings › Model accounts, then send a message to pick this up.`,
    };
  }
  // A paid provider refusing on money (AFK-840): never retried, whatever its
  // kind (AFK-1470), which `isRetryableApiError` already says.
  const refusal = moneyRefusal(paid, kind, text);
  if (refusal) return { ...none, stamp: "money", refusal, line: moneyLine(account, refusal) };
  if (kind === "rate_limit" && !paid) return { ...none, stamp: "usage_limit" };
  return null;
}

/** What a session says when its provider refused the conversation itself (AFK-12823), in the provider's words. */
function refusedLine(status: number, text: string, account: TurnAccount | null): string {
  const who = account ? refuserOf(account.provider) : "The model provider";
  const words = refusalMessage(text).replace(/^\d{3}\s+/, "");
  const said = /^\d{3}\.$/.test(words) ? "." : `: ${words}`;
  return (
    `${who} refused this conversation with a ${status}${said} ` +
    `Sending it again meets the same refusal unless what it refused has changed, so afk has not retried it.`
  );
}

/** What a session says when its provider refused it on money, naming when work resumes where the words say (AFK-11829). */
function moneyLine(account: TurnAccount, refusal: MoneyRefusal): string {
  const regain = regainAt(refusal.message);
  const waits = regain !== null ? `until ${resetWords(regain)}, or until it's raised there sooner and` : "until it's raised there and";
  return (
    `${refuserOf(account.provider)} refused ${account.name} on money: ${refusal.message} ` +
    `Work on it waits ${waits} the account's Check passes in Settings › Model accounts.`
  );
}

/** The provider's sentence out of the CLI's "API Error: 429 {…}" line, short enough for a push. */
function refusalMessage(text: string): string {
  const quoted = /"message"\s*:\s*"([^"]+)"/.exec(text)?.[1];
  const line = (quoted ?? text.replace(/^API Error:\s*/i, "")).trim().replace(/\s+/g, " ");
  const short = line.length > 200 ? `${line.slice(0, 197)}…` : line;
  return /[.!?…]$/.test(short) ? short : `${short}.`;
}

/**
 * How long to wait before making the request again — flat, not backed off.
 *
 * Exponential backoff is the reflex here and it is the wrong reflex, because
 * the thing backoff is protecting against is not present: **a failed request
 * costs nothing.** A 529 never reached the model and a 500 usually didn't
 * either, so no output tokens are billed and nothing counts against quota.
 * With the cost of an attempt at zero, the only thing a growing delay buys is
 * a longer wait after the API comes back — so a flat minute recovers within a
 * minute of the outage ending, whether that is at attempt three or attempt
 * two hundred.
 *
 * (The one exception, stated so nobody has to rediscover it: a 500 that fires
 * mid-stream, after the model has already generated. Those tokens are
 * consumed. It is rare, and the same cost was already paid by the turn that
 * died.)
 */
export const API_RETRY_DELAY_MS = 60_000;

/**
 * How many attempts before the platform stops and hands the session back.
 *
 * At one a minute this is four hours, and the number is a judgement about
 * *visibility* rather than about cost. A session retrying silently overnight
 * is a session you never learn about, and the failure it is hiding may not be
 * the one this module thinks it is. Four hours is longer than any incident
 * this product has actually sat through — the one that prompted AFK-96 ran
 * from 13:26 UTC — so reaching the cap is itself the signal that something
 * other than a Claude.ai outage is wrong.
 *
 * Past it the session does exactly what it did before AFK-96 existed: comes
 * to rest on `idle` and buzzes your phone.
 */
export const API_RETRY_MAX_ATTEMPTS = 240;

/** The whole budget, for the sentence that says it has run out. */
export const API_RETRY_BUDGET_MS = API_RETRY_DELAY_MS * API_RETRY_MAX_ATTEMPTS;

/**
 * What the platform types on your behalf.
 *
 * The words are yours — this is the message AFK-96 was filed about typing by
 * hand. It is pushed onto the input queue directly rather than through
 * `sendUserMessage`, so no `user_input` event is written and the transcript
 * never shows a bubble you did not type. What it shows instead is one italic
 * line per attempt, composed in `transcript.ts` from the `retry_scheduled`
 * event.
 */
export const API_RETRY_PROMPT = "Please continue";
