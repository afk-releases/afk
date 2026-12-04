import { describe, expect, it } from "vitest";
import type { SDKAssistantMessageError } from "@anthropic-ai/claude-agent-sdk";
import {
  API_RETRY_BUDGET_MS,
  API_RETRY_DELAY_MS,
  API_RETRY_MAX_ATTEMPTS,
  API_RETRY_PROMPT,
  isRetryableApiError,
  moneyRefusal,
  RETRYABLE_API_ERRORS,
  turnFault,
  type TurnFailure,
} from "@/lib/api-retry";
import type { AccountProvider, KiroSignInMark } from "@/lib/domain/clients";

/**
 * The retry policy, over every error kind the SDK can report.
 *
 * The whole risk in AFK-96 sits in this classification, and it is the half a
 * scripted CLI cannot exercise: `session-manager-accounts.test.ts` proves the wiring
 * with whatever kind its fixture happens to carry, and would go on passing if
 * `billing_error` quietly joined the retryable set and a stalled card started
 * being slept through for four hours at a time.
 *
 * So the list is asserted exhaustively and by name. `SDKAssistantMessageError`
 * is a closed union, and the `satisfies` below is what makes a new kind
 * arriving in a CLI upgrade a compile error here rather than a silent
 * omission — a kind nobody has classified reads as non-retryable at runtime
 * (the safe direction: the session stalls and buzzes, as it did before
 * AFK-96), but it should still be somebody's decision rather than a default.
 */

/** Every kind the union admits, as of SDK 2.1.273. */
const ALL_KINDS = [
  "authentication_failed",
  "oauth_org_not_allowed",
  "account_on_hold",
  "verification_required",
  "billing_error",
  "rate_limit",
  "overloaded",
  "invalid_request",
  "model_not_found",
  "server_error",
  "unknown",
  "max_output_tokens",
  "cloud_credential_error",
] as const satisfies readonly SDKAssistantMessageError[];

/* A kind removed from the union fails the `satisfies` above; a kind *added*
   to it would slip past, so the count is pinned too. Thirteen as of 2.1.273 —
   if this fails, an upgrade brought a new failure mode and somebody has to
   decide whether waiting fixes it. It has fired once and worked: the bump to
   2.1.273 (AFK-194) arrived with `verification_required` and
   `cloud_credential_error`, and this count is what made somebody classify
   them rather than let them default. */
const KINDS_IN_SDK = 13;

describe("which failures fix themselves", () => {
  it("covers every kind the SDK defines", () => {
    expect(ALL_KINDS).toHaveLength(KINDS_IN_SDK);
    expect(new Set(ALL_KINDS).size).toBe(KINDS_IN_SDK);
  });

  /* The three transient ones. `server_error` is the CLI's label for anything
     at or above 500, which is where both of the todo's quoted errors land. */
  it.each(["server_error", "overloaded", "unknown"] as const)("retries %s", (kind) => {
    expect(isRetryableApiError(kind)).toBe(true);
  });

  /* The absences are the load-bearing half: every one of these is still true
     in four hours, so retrying only hides the stall for the afternoon. */
  it.each([
    "authentication_failed",
    "oauth_org_not_allowed",
    "account_on_hold",
    "verification_required",
    "billing_error",
    "invalid_request",
    "model_not_found",
    "max_output_tokens",
    "cloud_credential_error",
  ] as const)("does not retry %s", (kind) => {
    expect(isRetryableApiError(kind)).toBe(false);
  });

  /* Considered and declined (AFK-96): a 429 does clear on its own, but on a
     schedule the platform cannot see, and a usage limit is a fact about your
     account you should be told rather than slept through. */
  it("does not retry rate_limit", () => {
    expect(isRetryableApiError("rate_limit")).toBe(false);
  });

  /* AFK-840: a paid provider has no usage window, so its 429 is a request
     rate and clears on its own, as overloaded does. A subscription's stays
     its window. */
  it("retries rate_limit on a paid account as throttling", () => {
    expect(isRetryableApiError("rate_limit", { paid: true, text: "API Error: 429 Too many requests" })).toBe(true);
    expect(isRetryableApiError("rate_limit", { paid: false, text: "API Error: 429 Too many requests" })).toBe(false);
  });

  /* AFK-841's probe: Google Cloud's zero quota is a 429 rate_limit that no
     wait clears, so a 429 that names a quota is the account's signal, never
     a retry. */
  it("does not retry a paid account's 429 that names a quota", () => {
    const text =
      'API Error: 429 {"error":{"code":429,"message":"Quota exceeded for aiplatform.googleapis.com/global_online_prediction_requests_per_base_model with base model: anthropic-claude-opus-5-5.","status":"RESOURCE_EXHAUSTED"}}';
    expect(isRetryableApiError("rate_limit", { paid: true, text })).toBe(false);
  });

  it("classifies nothing outside the set as retryable", () => {
    const retryable = ALL_KINDS.filter((k) => isRetryableApiError(k));
    expect(new Set(retryable)).toEqual(new Set(RETRYABLE_API_ERRORS));
  });

  /* `turnApiError` is null on every turn that ended for any other reason,
     which is almost all of them, and that null reaches this predicate. */
  it("reads a missing kind as nothing to retry", () => {
    expect(isRetryableApiError(null)).toBe(false);
    expect(isRetryableApiError(undefined)).toBe(false);
    expect(isRetryableApiError("")).toBe(false);
  });

  /* A kind the installed CLI has learned and the set has not. Non-retryable
     is the safe answer — the session stalls and buzzes, as before AFK-96. */
  it("reads an unrecognised kind as nothing to retry", () => {
    expect(isRetryableApiError("teapot")).toBe(false);
  });
});

describe("the schedule", () => {
  /* Flat, not backed off, because the thing backoff protects against is
     absent: a failed request bills no output tokens and counts against no
     quota, so a growing delay only buys a longer wait after the API returns.
     If this ever becomes a function of the attempt, that reasoning changed
     and `api-retry.ts` should say why. */
  it("waits a flat minute, whatever the attempt", () => {
    expect(API_RETRY_DELAY_MS).toBe(60_000);
  });

  /* Four hours. A judgement about visibility, not cost: a session retrying
     silently overnight is one you never learn about. */
  it("gives up after four hours", () => {
    expect(API_RETRY_BUDGET_MS).toBe(API_RETRY_DELAY_MS * API_RETRY_MAX_ATTEMPTS);
    expect(API_RETRY_BUDGET_MS / 3_600_000).toBe(4);
  });

  /* The words AFK-96 was filed about typing by hand. */
  it("types what you would have typed", () => {
    expect(API_RETRY_PROMPT).toBe("Please continue");
  });
});

describe("a paid provider refusing on money (AFK-840)", () => {
  const quota =
    'API Error: 429 {"error":{"code":429,"message":"Quota exceeded for aiplatform.googleapis.com/global_online_prediction_requests_per_base_model with base model: anthropic-claude-opus-5-5.","status":"RESOURCE_EXHAUSTED"}}';

  it("reads a 429 that names a quota as a quota, in the provider's words", () => {
    expect(moneyRefusal(true, "rate_limit", quota)).toEqual({
      kind: "quota",
      message:
        "Quota exceeded for aiplatform.googleapis.com/global_online_prediction_requests_per_base_model with base model: anthropic-claude-opus-5-5.",
    });
  });

  it("reads AFK-838's billing error and a spend limit", () => {
    expect(moneyRefusal(true, "billing_error", "API Error: 400 Credit balance is too low")?.kind).toBe("billing");
    expect(
      moneyRefusal(true, "invalid_request", "API Error: 400 You have reached your specified workspace API usage limits.")?.kind,
    ).toBe("spend_limit");
    expect(moneyRefusal(true, "authentication_failed", "AccessDeniedException ... explicit deny in a service control policy: DenyBedrockUsage")?.kind).toBe(
      "spend_limit",
    );
  });

  /* A fixture ops manager's turns on the hub (AFK-1470): the Console's
     workspace usage limit arrived as a 400 the CLI labels `unknown`, and was
     retried ten times after the account was stamped. */
  it("never retries a usage limit the CLI reports as unknown", () => {
    const text = "API Error: 400 You have reached your specified workspace API usage limits";
    expect(moneyRefusal(true, "unknown", text)?.kind).toBe("spend_limit");
    expect(isRetryableApiError("unknown", { paid: true, text })).toBe(false);
    expect(isRetryableApiError("server_error", { paid: true, text })).toBe(false);
    expect(isRetryableApiError("unknown", { paid: true, text: "API Error: Connection error." })).toBe(true);
    // A subscription's was retried here until AFK-12823, on the reading that
    // `unknown` is a dropped connection. Its 400 says the provider answered
    // and refused the request, which the same request meets again.
    expect(isRetryableApiError("unknown", { paid: false, text })).toBe(false);
  });

  it("leaves throttling, other failures and every subscription alone", () => {
    expect(moneyRefusal(true, "rate_limit", "API Error: 429 Too many requests")).toBeNull();
    expect(moneyRefusal(true, "server_error", "API Error: 529 Overloaded")).toBeNull();
    expect(moneyRefusal(false, "rate_limit", quota)).toBeNull();
    expect(moneyRefusal(false, "billing_error", "Credit balance is too low")).toBeNull();
  });
});

/* AFK-2048: one reading of a turn's end decides the account's stamp, the
   retry and the session's words, where two methods used to decide apart.
   Each row is a turn's failure on an account, and what it comes to. */
describe("what a turn's end comes to", () => {
  const sub = { name: "Default", provider: "subscription" as AccountProvider, providerSettings: {} };
  const key = { name: "Acme", provider: "anthropic" as AccountProvider, providerSettings: {} };
  const bedrock = { name: "Acme AWS", provider: "bedrock" as AccountProvider, providerSettings: {} };
  const kiroKey = { name: "Acme Kiro", provider: "kiro" as AccountProvider, providerSettings: {} };
  const mark: KiroSignInMark = { startUrl: "https://acme.awsapps.com/start", idcRegion: "us-east-1", profileName: "acme", by: "p1", at: "2026-11-26T00:00:00Z" };
  const signIn = { name: "Acme Sign-in", provider: "kiro" as AccountProvider, providerSettings: { signIn: mark } };
  const fail = (kind: TurnFailure["kind"], text: string): TurnFailure => ({ kind, text });
  // CLI 2.1.296 keeps only the body's error.message, after the status (AFK-1888).
  const noRoute = "Failed to authenticate. API Error: 403 afk: this client has no Claude account through the gateway";
  const noRouteJson =
    'API Error: 403 {"type":"error","error":{"type":"permission_error","message":"afk: this client has no Claude account through the gateway"}}';
  const noToken = "Failed to authenticate. API Error: 401 afk: this session has no valid gateway token";
  const killSwitch = "API Error: 503 afk: the kill switch is engaged, so this gateway refuses every request";
  const base64 = "API Error: 400 invalid base64 image data";

  const rows: [string, TurnFailure | null, boolean, typeof sub | typeof signIn | null, { stamp: string | null; retry: boolean; line: RegExp | null }][] = [
    ["a turn that ran clears every stamp", null, false, sub, { stamp: "clear", retry: false, line: null }],
    ["a turn that ended in error on nothing the API said clears nothing", null, true, sub, { stamp: null, retry: false, line: null }],
    ["a session on no account clears nothing", null, false, null, { stamp: null, retry: false, line: null }],
    ["an outage is retried", fail("server_error", "API Error: 529 Overloaded"), true, sub, { stamp: null, retry: true, line: null }],
    ["a subscription's refused token stamps and says Claude refused it", fail("authentication_failed", "API Error: 401 Invalid bearer token"), true, sub, { stamp: "token_refused", retry: false, line: /^Claude refused Default's token\./ }],
    ["a key the provider refuses with its own 403 stamps", fail("authentication_failed", 'API Error: 403 {"type":"error","error":{"type":"permission_error","message":"Your key lacks access"}}'), true, key, { stamp: "token_refused", retry: false, line: /^Anthropic refused Acme's key\./ }],
    ["Bedrock's refused credential stamps", fail("cloud_credential_error", "API Error: 403 The security token included in the request is invalid"), true, bedrock, { stamp: "token_refused", retry: false, line: /^Bedrock refused Acme AWS's key\./ }],
    ["a subscription's usage window stamps its limit and isn't retried", fail("rate_limit", "API Error: 429 rate limited"), true, sub, { stamp: "usage_limit", retry: false, line: null }],
    ["a paid account's throttling is retried", fail("rate_limit", "API Error: 429 Too many requests"), true, key, { stamp: null, retry: true, line: null }],
    ["a paid account's quota stamps money", fail("rate_limit", "API Error: 429 Quota exceeded for tokens"), true, key, { stamp: "money", retry: false, line: /^Anthropic refused Acme on money/ }],
    // AFK-1470: the Console's usage limit, labelled unknown, once stamped as money and retried every minute.
    ["AFK-1470's usage limit stamps money and isn't retried", fail("unknown", "API Error: 400 You have reached your specified workspace API usage limits"), true, key, { stamp: "money", retry: false, line: /on money: 400 You have reached your specified workspace API usage limits\./ }],
    // AFK-11829: words that name when access comes back say the work waits until then, or a raise and a Check.
    ["a usage limit that names its reset says work waits until then", fail("unknown", "API Error: 400 You have reached your specified workspace API usage limits. You will regain access on 2026-12-01 at 00:00 UTC."), true, key, { stamp: "money", retry: false, line: /UTC\. Work on it waits until (?:\w{3} 1 Dec )?\d{2}:\d{2}, or until it's raised there sooner and the account's Check passes in Settings › Model accounts\.$/ }],
    ["a credit balance names no reset and waits on a raise and a Check", fail("billing_error", "API Error: 400 Credit balance is too low"), true, key, { stamp: "money", retry: false, line: /Work on it waits until it's raised there and the account's Check passes in Settings › Model accounts\.$/ }],
    ["the gateway's no-route 403 stamps nothing, names the cell, says the key was never sent", fail("authentication_failed", noRoute), true, key, { stamp: null, retry: false, line: /^The gateway in cell-a refused this model call itself: it holds no Claude route for this client, so Acme's key was never sent to Anthropic\..*cell-a's cell agent's gateway: log lines/ }],
    ["the gateway's no-route 403 in its JSON form too", fail("authentication_failed", noRouteJson), true, sub, { stamp: null, retry: false, line: /holds no Claude route for this client, so Default's token was never sent/ }],
    ["the gateway's own 401 quotes it and stamps nothing", fail("authentication_failed", noToken), true, key, { stamp: null, retry: false, line: /^The gateway in cell-a refused this model call itself \("this session has no valid gateway token"\), so Acme's key was never sent.*afk parks the session now: a message or Revive starts it again in a fresh pod with a new token\./ }],
    // AFK-10455: a Kiro account on a sign-in holds no key, and is signed in again rather than pasted.
    ["a Kiro sign-in's refusal names the sign-in and asks to sign in again", fail("authentication_failed", "API Error: 403 The bearer token included in the request is invalid"), true, signIn, { stamp: "token_refused", retry: false, line: /^Kiro refused Acme Sign-in's sign-in\. Sign in again in Settings › Model accounts, then send a message to pick this up\.$/ }],
    ["a Kiro key's refusal still names the key and asks for a fresh one", fail("authentication_failed", "API Error: 403 The bearer token included in the request is invalid"), true, kiroKey, { stamp: "token_refused", retry: false, line: /^Kiro refused Acme Kiro's key\. Paste a fresh one into Settings › Model accounts/ }],
    ["the gateway's no-route 403 names a Kiro sign-in as the sign-in never sent", fail("authentication_failed", noRoute), true, signIn, { stamp: null, retry: false, line: /so Acme Sign-in's sign-in was never sent to Kiro\./ }],
    ["the gateway's kill switch is an outage, retried", fail("server_error", killSwitch), true, key, { stamp: null, retry: true, line: null }],
    // AFK-12823: Bedrock's 400 reaches the CLI labelled unknown, and was retried every minute for four hours.
    ["Bedrock's 400 labelled unknown isn't retried and says it refused the conversation", fail("unknown", base64), true, bedrock, { stamp: null, retry: false, line: /^Bedrock refused this conversation with a 400: invalid base64 image data\. Sending it again meets the same refusal unless what it refused has changed, so afk has not retried it\.$/ }],
    ["a 400 on no account says so in neutral words", fail("unknown", base64), true, null, { stamp: null, retry: false, line: /^The model provider refused this conversation with a 400: invalid base64 image data\. Sending it again/ }],
    ["a subscription's 400 quotes the words out of the body", fail("invalid_request", 'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"messages.3.content.0.image.source.base64: invalid base64 data"}}'), true, sub, { stamp: null, retry: false, line: /^Claude refused this conversation with a 400: messages\.3\.content\.0\.image\.source\.base64: invalid base64 data\. Sending/ }],
    ["a 404 is a refusal too", fail("model_not_found", "API Error: 404 model: claude-nonesuch"), true, key, { stamp: null, retry: false, line: /^Anthropic refused this conversation with a 404: model: claude-nonesuch\./ }],
    ["a 408 is a timeout, retried", fail("unknown", "API Error: 408 Request timeout"), true, bedrock, { stamp: null, retry: true, line: null }],
    ["a failure with no response at all is retried", fail("unknown", "API Error: Connection error."), true, bedrock, { stamp: null, retry: true, line: null }],
    ["a 500 labelled unknown is retried", fail("unknown", "API Error: 500 Internal server error"), true, key, { stamp: null, retry: true, line: null }],
  ];

  it.each(rows)("%s", (_, failure, isError, account, want) => {
    const fault = turnFault(failure, { isError, account, cell: "cell-a" });
    expect({ stamp: fault.stamp, retry: fault.retry }).toEqual({ stamp: want.stamp, retry: want.retry });
    if (want.line) expect(fault.line).toMatch(want.line);
    else expect(fault.line).toBeNull();
  });

  // AFK-12823: the result's api_error_status first, the "API Error: NNN" line where it has none.
  it("reads the status off the result before the error line", () => {
    const words = fail("unknown", "API Error: invalid base64 image data");
    expect(turnFault(words, { isError: true, account: bedrock, status: 400 })).toMatchObject({ status: 400, retry: false, line: expect.stringMatching(/^Bedrock refused this conversation with a 400: invalid base64 image data\./) });
    expect(turnFault(words, { isError: true, account: bedrock })).toMatchObject({ status: null, retry: true, line: null });
    expect(turnFault(fail("unknown", base64), { isError: true, account: bedrock, status: 503 })).toMatchObject({ status: 503, retry: true });
    expect(turnFault(fail("unknown", base64), { isError: true, account: bedrock, status: null }).status).toBe(400);
    expect(turnFault(null, { isError: true, account: bedrock, status: 400 }).status).toBeNull();
  });

  // AFK-7651: a background task's notice ended a result of no turns just after AFK-7230's Do met its window.
  it("clears nothing on a result of no turns, which reached no model", () => {
    expect(turnFault(null, { isError: false, account: sub, turns: 0 }).stamp).toBeNull();
    expect(turnFault(null, { isError: false, account: sub, turns: 1 }).stamp).toBe("clear");
  });

  // AFK-4197: every call from its pod carries the refused token, so the session parks rather than wait.
  it("parks the session on the gateway's refusal of its own token, and on no other answer", () => {
    expect(turnFault(fail("authentication_failed", noToken), { isError: true, account: key, cell: "cell-a" }).parks).toBe("refused");
    for (const failure of [fail("authentication_failed", noRoute), fail("server_error", killSwitch), fail("authentication_failed", "API Error: 401 Invalid bearer token")]) {
      expect(turnFault(failure, { isError: true, account: key, cell: "cell-a" }).parks).toBeUndefined();
    }
  });

  it("names no direct_response in the gateway's words, which its 401s don't log", () => {
    for (const text of [noRoute, noToken]) {
      expect(turnFault(fail("authentication_failed", text), { isError: true, account: key, cell: "cell-a" }).line).not.toMatch(/direct_response/);
    }
  });

  it("says the cell's gateway where the cell isn't known", () => {
    expect(turnFault(fail("authentication_failed", noRoute), { isError: true, account: key }).line).toMatch(/^This session's cell gateway refused/);
  });

  // AFK-8299: Kiro refuses a seat's used-up month in words alone, which the Kiro conversion carries in the result's `errors`.
  it("stamps a Kiro seat's usage window on Kiro's monthly refusal, whatever its case, and nothing else", () => {
    const seat = { name: "Acme Kiro", provider: "kiro" as AccountProvider, providerSettings: {} };
    const said = "You've reached your monthly usage limit. Please return next month to continue building. (Request ID: 4fc7)";
    expect(turnFault(null, { isError: true, errors: [said], account: seat })).toMatchObject({ stamp: "usage_limit", retry: false, line: null });
    expect(turnFault(null, { isError: true, errors: [said.toUpperCase()], account: seat }).stamp).toBe("usage_limit");
    // Any other failure is left to the seat's credits read, as before.
    expect(turnFault(null, { isError: true, errors: ["kiro-cli exited (1)"], account: seat }).stamp).toBeNull();
    // A subscription's turn saying the same words is not Kiro's refusal.
    expect(turnFault(null, { isError: true, errors: [said], account: sub }).stamp).toBeNull();
  });
});
