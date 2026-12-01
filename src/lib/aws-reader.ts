import { createHash, createHmac } from "node:crypto";
import { kube } from "./cells/kube";
import { onHub } from "./hub";
import { log } from "./log";
import { endAwsRequest, startAwsRequest } from "./store/bound/aws-reads";

/**
 * AWS's spend reader (AFK-10846, the Ops policy's *Cloud identities and
 * guards*, trust AFK-11708): how afk's ops manager reads the AWS rehearsal's
 * spend, the budget's and a month's by service, with no person and no key.
 *
 * - **A role with no key.** The management account's root (afk-deploy's
 *   `aws/management`) makes it, trusted by the hub's cluster's issuer for
 *   ServiceAccount `afk-aws-reader` alone, which no pod runs as (the hub
 *   chart's `awsReader`). It may call Cost Explorer's GetCostAndUsage on one
 *   billing view, which holds the rehearsal's accounts alone, and view the
 *   one budget. The chart lets the hub's server create that account's tokens
 *   and nothing else, and hands it the role, the view and the budget, so
 *   none of them is in this code.
 * - **The hub reads, and the session gets figures.** Unlike Azure's reader
 *   (`gateway/azure-reader.ts`), whose bearer token a cell's gateway puts in,
 *   AWS signs each request, so nothing is leased: `aws_spend` has the hub
 *   create the account's token by TokenRequest for STS's audience, assume
 *   the role on it for 15 minutes, and make the read. Every request is fixed
 *   here, its host, operation and body, and none takes a URL or a body from
 *   the session. The credentials live in this call's memory alone, never on
 *   disk, in OpenBao or in a gateway's slot, and the session gets the
 *   figures alone. The hub's log names the lifetime STS gave the
 *   credential, in seconds, the number alone.
 * - **Each request is recorded** in `aws_reads`: the session, the read it
 *   asked, the operation, AWS's status and what it bills, never a credential
 *   or AWS's answer. Its row is written before it is sent. Cost Explorer
 *   bills $0.01 a request, and the reader refuses one past
 *   `MONTHLY_COST_REQUESTS` in a calendar month: a GetCostAndUsage row takes
 *   its place under the cap in the same locked transaction that counts the
 *   month's rows, so requests in flight, refused or never answered all
 *   count, and two started together can't both take the last place.
 */

/** The audience STS takes a web identity token for, as the role's trust names it. */
const STS_AUDIENCE = "sts.amazonaws.com";

/** Cost Explorer and Budgets answer in us-east-1 alone, and STS there too. */
const REGION = "us-east-1";

/** How long the assumed session lasts: STS's least. The account's own token lasts only as long as the trade needs. */
const SESSION_S = 15 * 60;
const ACCOUNT_TOKEN_TTL_S = 10 * 60;

/**
 * Pages of one month's read at most, against a NextPageToken that never
 * ends: each page is a billed request. A month at MONTHLY granularity,
 * grouped by service and by linked account over the view's two accounts,
 * is a few dozen groups and fits on one page, so 5 leaves room for
 * Cost Explorer paging smaller while capping one read at $0.05, 5% of the
 * month's cap.
 */
const MAX_PAGES = 5;

/** GetCostAndUsage requests in a calendar month (UTC) at most: the Ops policy's cap (trust AFK-11708). */
export const MONTHLY_COST_REQUESTS = 100;

/** What one GetCostAndUsage request bills, in cents. */
const COST_REQUEST_CENTS = 1;

const ROLE_ARN = /^arn:aws:iam::(\d{12}):role\/[\w+=,.@/-]{1,512}$/;
const BILLING_VIEW_ARN = /^arn:aws:billing::(\d{12}):billingview\/[-a-zA-Z0-9/:_+=.@]{1,43}$/;
const BUDGET_NAME = /^[^:\\]{1,100}$/;
const K8S_NAME = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;

/** The reader as the hub chart names it: the role, the billing view its costs are read through, the budget it views, and the account it is trusted for. */
export interface AwsReader {
  roleArn: string;
  /** The account that holds the role, the view and the budget: the organisation's management account. */
  accountId: string;
  billingViewArn: string;
  budget: string;
  namespace: string;
  serviceAccount: string;
}

/** An assumed session's credentials, never kept. */
export interface AwsSession {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
}

/** What a budget's read answers. */
export interface BudgetRead {
  budget: string;
  limit: string;
  actual: string;
  forecast: string | null;
  unit: string;
  periodStart: string | null;
  updatedAt: string | null;
}

/** What a month's read answers: each service's cost in each account, the largest first. */
export interface MonthRead {
  month: string;
  unit: string;
  total: string;
  /** Whether AWS marks the month's figures estimated, as it does until the month's bill is final. */
  estimated: boolean;
  byService: { service: string; account: string; amount: string }[];
  /** GetCostAndUsage requests this read made, each $0.01. */
  requests: number;
}

/** Who reads, and what: the session's own, for each request's record. */
export interface AwsReadCaller {
  productId: string;
  sessionId: string;
}

/** What a read calls out to, swapped in tests. */
interface Deps {
  /** The reader, from the hub chart's environment; why not, where it names none or names it wrong. */
  reader: () => AwsReader | string;
  /** POST a TokenRequest for the account, for STS's audience; answers the token. */
  accountToken: (r: AwsReader, expirationSeconds: number) => Promise<string>;
  fetch: typeof fetch;
  now: () => Date;
}

/** The account the chart names for the reader, as `namespace/name`, or null where it isn't one. */
function readerAccount(value: string): { namespace: string; serviceAccount: string } | null {
  const parts = value.split("/");
  if (parts.length !== 2) return null;
  const [namespace, serviceAccount] = parts;
  return parts.every((p) => K8S_NAME.test(p)) ? { namespace, serviceAccount } : null;
}

/** The 12-digit account an ARN names, by its pattern, or null where it doesn't match. */
const arnAccount = (pattern: RegExp, arn: string) => pattern.exec(arn)?.[1] ?? null;

/** The reader the hub chart names (`awsReader`), or why there is none. */
export function awsReaderFromEnv(env: Record<string, string | undefined> = process.env): AwsReader | string {
  const read = (name: string) => env[`AFK_AWS_READER_${name}`]?.trim() ?? "";
  const [roleArn, billingViewArn, budget] = [read("ROLE_ARN"), read("BILLING_VIEW_ARN"), read("BUDGET")];
  if (!roleArn) return "this hub's chart names no AWS reader (awsReader)";
  const accountId = arnAccount(ROLE_ARN, roleArn);
  const account = readerAccount(read("ACCOUNT"));
  const why = [
    [!accountId, "this hub's chart names an AWS reader whose roleArn isn't an IAM role's ARN"],
    [arnAccount(BILLING_VIEW_ARN, billingViewArn) !== accountId, "this hub's chart names no billing view, in the role's own account, for its AWS reader"],
    [!BUDGET_NAME.test(budget), "this hub's chart names no budget for its AWS reader"],
    [!account, "this hub's chart names no ServiceAccount for its AWS reader"],
  ] as const;
  const refused = why.find(([fails]) => fails);
  if (refused) return refused[1];
  return { roleArn, accountId: accountId!, billingViewArn, budget, ...account! };
}

async function accountTokenRequest(r: AwsReader, expirationSeconds: number): Promise<string> {
  const answer = await kube().create(`/api/v1/namespaces/${r.namespace}/serviceaccounts/${r.serviceAccount}/token`, {
    apiVersion: "authentication.k8s.io/v1",
    kind: "TokenRequest",
    spec: { audiences: [STS_AUDIENCE], expirationSeconds },
  });
  const token = (answer.status as { token?: unknown } | undefined)?.token;
  if (typeof token !== "string" || !token) throw new Error("the cluster answered the reader's TokenRequest with no token");
  return token;
}

const DEPS: Deps = { reader: () => awsReaderFromEnv(), accountToken: accountTokenRequest, fetch: (...a) => fetch(...a), now: () => new Date() };
const deps: Deps = { ...DEPS };

export function setAwsReaderDeps(over: Partial<Deps> | null): void {
  Object.assign(deps, over ?? DEPS);
}

function awsMessage(text: string): string | null {
  try {
    const e = JSON.parse(text) as { Error?: { Message?: unknown }; message?: unknown; Message?: unknown };
    const m = e.Error?.Message ?? e.message ?? e.Message;
    return typeof m === "string" ? m : null;
  } catch {
    return /<Message>([^<]*)<\/Message>/.exec(text)?.[1] ?? null;
  }
}

/** One read in progress: who asked it, and what, for each request's record. */
interface Reading extends AwsReadCaller {
  read: "budget" | "month" | "scope";
  month: string | null;
}

/** One request to AWS: the read it is for, its operation, what it bills, whether the month's cap holds it, and where it goes. */
interface AwsCall {
  reading: Reading;
  operation: string;
  costCents: number;
  capped: boolean;
  url: string;
  init: RequestInit;
}

/** The calendar month's cap on Cost Explorer's requests, from the first of `now`'s month (UTC). */
const monthCap = (now: Date) => ({ since: `${now.toISOString().slice(0, 7)}-01T00:00:00.000Z`, most: MONTHLY_COST_REQUESTS });

/**
 * One request to AWS; its status and text. Its row is written before it is
 * sent, and a capped request is refused, sending nothing, once the month's
 * cap is taken; the row gets AWS's status once it answers, and keeps none
 * where no answer came.
 */
async function request({ reading, operation, costCents, capped, url, init }: AwsCall): Promise<{ status: number; text: string }> {
  const now = deps.now();
  const row = { at: now.toISOString(), sessionId: reading.sessionId, productId: reading.productId, read: reading.read, month: reading.month, operation, costCents };
  const started = await startAwsRequest(row, capped ? monthCap(now) : null);
  if ("refused" in started) {
    throw new Error(`the reader has made ${started.refused} Cost Explorer requests this month, the most the Ops policy allows (${MONTHLY_COST_REQUESTS}); it reads again from the 1st`);
  }
  const res = await deps.fetch(url, init).catch((e: Error) => {
    throw new Error(`AWS gave no answer to ${operation}: ${e.message}`);
  });
  await endAwsRequest(started.id, res.status);
  return { status: res.status, text: await res.text() };
}

/** The role assumed on the account's token: STS `AssumeRoleWithWebIdentity`, unsigned, named for the session that reads. */
async function assumeReader(reading: Reading, r: AwsReader, token: string): Promise<AwsSession> {
  const params = new URLSearchParams({
    Action: "AssumeRoleWithWebIdentity",
    Version: "2011-06-15",
    RoleArn: r.roleArn,
    RoleSessionName: `afk-${reading.sessionId}`.replace(/[^\w+=,.@-]/g, "-").slice(0, 64),
    DurationSeconds: String(SESSION_S),
    WebIdentityToken: token,
  });
  const { status, text } = await request({
    reading,
    operation: "AssumeRoleWithWebIdentity",
    costCents: 0,
    capped: false,
    url: `https://sts.${REGION}.amazonaws.com/`,
    init: {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: params.toString(),
      signal: AbortSignal.timeout(20_000),
    },
  });
  if (status < 200 || status >= 300) throw new Error(`AWS refused the reader's token for ${r.roleArn}: ${awsMessage(text) ?? `HTTP ${status}`}`);
  const c = (JSON.parse(text) as { AssumeRoleWithWebIdentityResponse: { AssumeRoleWithWebIdentityResult: { Credentials: StsCredentials } } })
    .AssumeRoleWithWebIdentityResponse.AssumeRoleWithWebIdentityResult.Credentials;
  const lifetimeS = credentialLifetimeS(c.Expiration, deps.now());
  const lifetime = lifetimeS === null ? "STS named no expiry for its credential" : `STS gave its credential a lifetime of ${lifetimeS} s`;
  log.info("aws-reader", `session ${reading.sessionId} assumed AWS's reader; ${lifetime}`, { credentialLifetimeS: lifetimeS });
  return { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken };
}

/** STS's credentials as its JSON answer gives them: Expiration in epoch seconds, or as a time. */
interface StsCredentials {
  AccessKeyId: string;
  SecretAccessKey: string;
  SessionToken: string;
  Expiration?: unknown;
}

/** The whole seconds from `now` to a credential's expiry, as STS gives it in epoch seconds or as a time; null where it gives none that reads. */
export function credentialLifetimeS(expiration: unknown, now: Date): number | null {
  const at = typeof expiration === "number" ? expiration * 1000 : typeof expiration === "string" ? Date.parse(expiration) : NaN;
  return Number.isFinite(at) ? Math.round((at - now.getTime()) / 1000) : null;
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const hmac = (k: string | Buffer, s: string) => createHmac("sha256", k).update(s).digest();

/** One AWS JSON 1.1 call to sign: who signs, the host and its signing name, the target, the body and when. */
export interface JsonCallToSign {
  session: AwsSession;
  host: string;
  service: string;
  target: string;
  payload: string;
  at: Date;
}

/** The headers of one AWS JSON 1.1 call to `target` on `host`, signed by SigV4 as `session`. */
export function signedJsonHeaders({ session, host, service, target, payload, at }: JsonCallToSign): Record<string, string> {
  const amzDate = at.toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  const day = amzDate.slice(0, 8);
  const signed: Record<string, string> = {
    "content-type": "application/x-amz-json-1.1",
    host,
    "x-amz-date": amzDate,
    "x-amz-security-token": session.sessionToken,
    "x-amz-target": target,
  };
  const names = Object.keys(signed).sort();
  const canonical = ["POST", "/", "", names.map((n) => `${n}:${signed[n]}\n`).join(""), names.join(";"), sha(payload)].join("\n");
  const scope = `${day}/${REGION}/${service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${session.secretAccessKey}`, day), REGION), service), "aws4_request");
  const { host: _host, ...headers } = signed;
  return {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${session.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${createHmac("sha256", key).update(toSign).digest("hex")}`,
  };
}

/** The two calls the reader makes, each fixed: its host, signing name and target. */
const CALLS = {
  DescribeBudget: { host: "budgets.amazonaws.com", service: "budgets", target: "AWSBudgetServiceGateway.DescribeBudget", cents: 0, capped: false },
  GetCostAndUsage: { host: `ce.${REGION}.amazonaws.com`, service: "ce", target: "AWSInsightsIndexService.GetCostAndUsage", cents: COST_REQUEST_CENTS, capped: true },
} as const;

/** One signed call to `operation` with `body`; AWS's status and text, whatever it answered. */
async function signedCall(reading: Reading, session: AwsSession, operation: keyof typeof CALLS, body: unknown): Promise<{ status: number; text: string }> {
  const call = CALLS[operation];
  const payload = JSON.stringify(body);
  return request({
    reading,
    operation,
    costCents: call.cents,
    capped: call.capped,
    url: `https://${call.host}/`,
    init: {
      method: "POST",
      headers: signedJsonHeaders({ session, host: call.host, service: call.service, target: call.target, payload, at: deps.now() }),
      body: payload,
      signal: AbortSignal.timeout(30_000),
    },
  });
}

const answered = (status: number) => status >= 200 && status < 300;

/** One signed call to `operation`, its answer parsed; a refusal throws, naming AWS's message. */
async function jsonCall(reading: Reading, session: AwsSession, operation: keyof typeof CALLS, body: unknown): Promise<Record<string, unknown>> {
  const { status, text } = await signedCall(reading, session, operation, body);
  if (!answered(status)) throw new Error(`AWS refused ${operation} (${status}): ${awsMessage(text) ?? "no message"}`);
  return JSON.parse(text) as Record<string, unknown>;
}

/** The reader, and a session assumed for the caller; the caller has checked the session is afk's ops manager. */
async function readerSession(reading: Reading): Promise<{ reader: AwsReader; session: AwsSession }> {
  if (!onHub()) throw new Error("AWS's reader reads from a hub, since the role trusts the issuer of the hub's cluster");
  const reader = deps.reader();
  if (typeof reader === "string") throw new Error(reader);
  const token = await deps.accountToken(reader, ACCOUNT_TOKEN_TTL_S).catch((e) => {
    throw new Error(`the cluster made no token for ${reader.namespace}/${reader.serviceAccount}: ${(e as Error).message}`);
  });
  return { reader, session: await assumeReader(reading, reader, token) };
}

interface Spend {
  Amount?: string;
  Unit?: string;
}

const epoch = (v: unknown) => (typeof v === "number" ? new Date(v * 1000).toISOString() : null);

/** The budget the chart names: its limit, and its actual and forecast spend this period. */
export async function readBudget(caller: AwsReadCaller): Promise<BudgetRead> {
  const reading: Reading = { ...caller, read: "budget", month: null };
  const { reader, session } = await readerSession(reading);
  const got = await jsonCall(reading, session, "DescribeBudget", { AccountId: reader.accountId, BudgetName: reader.budget });
  const b = got.Budget as { BudgetLimit?: Spend; CalculatedSpend?: { ActualSpend?: Spend; ForecastedSpend?: Spend }; TimePeriod?: { Start?: unknown }; LastUpdatedTime?: unknown } | undefined;
  if (!b?.CalculatedSpend?.ActualSpend?.Amount) throw new Error(`Budgets answered no actual spend for ${reader.budget}`);
  const read: BudgetRead = {
    budget: reader.budget,
    limit: b.BudgetLimit?.Amount ?? "",
    actual: b.CalculatedSpend.ActualSpend.Amount,
    forecast: b.CalculatedSpend.ForecastedSpend?.Amount ?? null,
    unit: b.CalculatedSpend.ActualSpend.Unit ?? b.BudgetLimit?.Unit ?? "USD",
    periodStart: epoch(b.TimePeriod?.Start),
    updatedAt: epoch(b.LastUpdatedTime),
  };
  log.info("aws-reader", `session ${caller.sessionId} read budget ${reader.budget}: ${read.actual} of ${read.limit} ${read.unit}`);
  return read;
}

/** The first day of `month` (`YYYY-MM`) and of the month after, as Cost Explorer's TimePeriod takes them. */
export function monthPeriod(month: string): { Start: string; End: string } {
  const m = MONTH.exec(month);
  if (!m) throw new Error(`a month is YYYY-MM, not ${month}`);
  const [year, mon] = [Number(m[1]), Number(m[2])];
  const next = mon === 12 ? `${year + 1}-01` : `${year}-${String(mon + 1).padStart(2, "0")}`;
  return { Start: `${month}-01`, End: `${next}-01` };
}

/** One page of GetCostAndUsage's answer, as the reader reads it. */
interface CostPage {
  ResultsByTime?: { Estimated?: boolean; Groups?: { Keys?: string[]; Metrics?: { UnblendedCost?: Spend } }[] }[];
  NextPageToken?: unknown;
}

/** A page's costs by service and account, whether any of its figures is estimated, and the unit they are in. */
function pageCosts(page: CostPage): { costs: MonthRead["byService"]; estimated: boolean; unit: string | null } {
  const results = page.ResultsByTime ?? [];
  const groups = results.flatMap((r) => r.Groups ?? []).filter((g) => g.Metrics?.UnblendedCost?.Amount);
  return {
    costs: groups.map((g) => ({ service: g.Keys?.[0] ?? "", account: g.Keys?.[1] ?? "", amount: g.Metrics!.UnblendedCost!.Amount! })),
    estimated: results.some((r) => !!r.Estimated),
    unit: groups.find((g) => g.Metrics?.UnblendedCost?.Unit)?.Metrics?.UnblendedCost?.Unit ?? null,
  };
}

/** Every page of one month's GetCostAndUsage through the reader's billing view, each taking its place under the cap. */
async function costPages(reading: Reading, session: AwsSession, reader: AwsReader, period: { Start: string; End: string }): Promise<CostPage[]> {
  const pages: CostPage[] = [];
  let next: string | undefined;
  do {
    if (pages.length === MAX_PAGES) throw new Error(`Cost Explorer had more than ${MAX_PAGES} pages for ${reading.month}`);
    const page = (await jsonCall(reading, session, "GetCostAndUsage", {
      BillingViewArn: reader.billingViewArn,
      TimePeriod: period,
      Granularity: "MONTHLY",
      Metrics: ["UnblendedCost"],
      GroupBy: [
        { Type: "DIMENSION", Key: "SERVICE" },
        { Type: "DIMENSION", Key: "LINKED_ACCOUNT" },
      ],
      ...(next ? { NextPageToken: next } : {}),
    })) as CostPage;
    pages.push(page);
    next = typeof page.NextPageToken === "string" && page.NextPageToken ? page.NextPageToken : undefined;
  } while (next);
  return pages;
}

/** `month`'s cost (`YYYY-MM`, this month where none is named) in the accounts the billing view holds, by service and account, tax among the services. */
export async function readMonth(caller: AwsReadCaller, month?: string): Promise<MonthRead> {
  const now = deps.now();
  const asked = month ?? now.toISOString().slice(0, 7);
  const period = monthPeriod(asked);
  if (period.Start > now.toISOString().slice(0, 10)) throw new Error(`${asked} hasn't begun`);
  const reading: Reading = { ...caller, read: "month", month: asked };
  const { reader, session } = await readerSession(reading);
  const pages = (await costPages(reading, session, reader, period)).map(pageCosts);
  const byService = pages.flatMap((p) => p.costs).sort((a, b) => Number(b.amount) - Number(a.amount));
  const unit = pages.find((p) => p.unit)?.unit ?? "USD";
  const total = byService.reduce((sum, g) => sum + Number(g.amount), 0).toFixed(2);
  const requests = pages.length;
  log.info("aws-reader", `session ${caller.sessionId} read ${asked}'s cost through ${reader.billingViewArn}: ${total} ${unit} in ${requests} request${requests === 1 ? "" : "s"}`);
  return { month: asked, unit, total, estimated: pages.some((p) => p.estimated), byService, requests };
}

/** What the scope probe answers: whether IAM refused the unscoped call, and the code that says so. */
export interface ScopeRead {
  /** true where IAM refused it, false where Cost Explorer answered it, null where neither reads. */
  held: boolean | null;
  code: string;
}

/** The error type of an AWS JSON answer, as botocore reads `__type`: cut before its first `:` and after its last `#`. */
export function awsErrorType(text: string): string | null {
  try {
    const type = (JSON.parse(text) as { __type?: unknown }).__type;
    return typeof type === "string" ? (type.split(":")[0].split("#").pop() ?? null) : null;
  } catch {
    return null;
  }
}

/**
 * Whether the role's grant holds Cost Explorer to the billing view: one
 * GetCostAndUsage for this month with no BillingViewArn and no grouping, so
 * a wrong grant reads one total at most, and its answer is never parsed.
 * IAM's AccessDeniedException reads held, a 2xx not held, and anything else
 * no reading, naming its code. It answers no figure.
 */
export async function readScope(caller: AwsReadCaller): Promise<ScopeRead> {
  const month = deps.now().toISOString().slice(0, 7);
  const reading: Reading = { ...caller, read: "scope", month };
  const { session } = await readerSession(reading);
  const { status, text } = await signedCall(reading, session, "GetCostAndUsage", { TimePeriod: monthPeriod(month), Granularity: "MONTHLY", Metrics: ["UnblendedCost"] });
  const code = answered(status) ? `HTTP ${status}` : (awsErrorType(text) ?? `HTTP ${status}`);
  const held = answered(status) ? false : code === "AccessDeniedException" ? true : null;
  log.info("aws-reader", `session ${caller.sessionId} probed the reader's scope: ${code}, ${held === null ? "no reading" : held ? "held" : "not held"}`);
  return { held, code };
}
