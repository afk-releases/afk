import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./hub", async (real) => ({ ...(await real<typeof import("./hub")>()), onHub: () => true }));

import { createProduct } from "./store/bound/products";
import { createSession } from "./store/bound/sessions";
import { awsSpendTools } from "./tools/aws-spend";
import type { TextTool } from "./harness-tool";
import { awsErrorType, awsReaderFromEnv, credentialLifetimeS, readScope, MONTHLY_COST_REQUESTS, monthPeriod, readBudget, readMonth, setAwsReaderDeps, signedJsonHeaders, type AwsReader } from "./aws-reader";
import { connection } from "./store/bound/connection";
import { endAwsRequest, startAwsRequest } from "./store/bound/aws-reads";
import { log } from "./log";

const n = () => Math.random().toString(36).slice(2, 8);
const READER: AwsReader = {
  roleArn: "arn:aws:iam::111111111111:role/afk/afk-fixture-aws-reader",
  accountId: "111111111111",
  billingViewArn: "arn:aws:billing::111111111111:billingview/custom-fixture",
  budget: "fixture-rehearsal",
  namespace: "afk",
  serviceAccount: "afk-aws-reader",
};

/** STS, Budgets and Cost Explorer, stood in for: what each call sent, by host, and what it answers. */
const calls: { host: string; headers: Record<string, string>; body: string }[] = [];
const asked: { account: string; ttl: number }[] = [];
type Answer = { status: number; body: unknown };
function aws(answers: Partial<Record<"sts" | "budgets" | "ce", (body: string, i: number) => Answer>> = {}): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const host = new URL(String(url)).host;
    const body = String(init?.body ?? "");
    calls.push({ host, headers: init?.headers as Record<string, string>, body });
    const kind = host.split(".")[0] as "sts" | "budgets" | "ce";
    const i = calls.filter((c) => c.host === host).length - 1;
    const { status, body: answer } = (answers[kind] ?? DEFAULTS[kind])(body, i);
    return new Response(JSON.stringify(answer), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}
const DEFAULTS: Record<"sts" | "budgets" | "ce", (body: string, i: number) => Answer> = {
  sts: () => ({
    status: 200,
    body: { AssumeRoleWithWebIdentityResponse: { AssumeRoleWithWebIdentityResult: { Credentials: { AccessKeyId: "ASIAFIXTURE", SecretAccessKey: "the-secret", SessionToken: "the-session", Expiration: Date.parse("2026-11-29T10:15:00Z") / 1000 } } } },
  }),
  budgets: () => ({
    status: 200,
    body: {
      Budget: {
        BudgetName: "fixture-rehearsal",
        BudgetLimit: { Amount: "250.0", Unit: "USD" },
        CalculatedSpend: { ActualSpend: { Amount: "12.34", Unit: "USD" }, ForecastedSpend: { Amount: "40.5", Unit: "USD" } },
        TimePeriod: { Start: 1796083200 },
        LastUpdatedTime: 1796126400,
      },
    },
  }),
  ce: () => ({
    status: 200,
    body: {
      ResultsByTime: [
        {
          Estimated: true,
          Groups: [
            { Keys: ["Tax", "222222222222"], Metrics: { UnblendedCost: { Amount: "1.5", Unit: "USD" } } },
            { Keys: ["Amazon Elastic Kubernetes Service", "222222222222"], Metrics: { UnblendedCost: { Amount: "4.25", Unit: "USD" } } },
          ],
        },
      ],
    },
  }),
};

// The cap counts every product's requests in a month, so each test starts from none.
beforeEach(async () => {
  await connection.db.prepare("DELETE FROM aws_reads").run();
});

afterEach(() => {
  vi.restoreAllMocks();
  setAwsReaderDeps(null);
  calls.length = 0;
  asked.length = 0;
});

/** A row as the reader writes one, for a request made before the test: its status where AWS answered. */
async function seed(row: { at: string; productId: string; sessionId: string; read: "budget" | "month" | "scope"; month: string | null; operation: string; costCents: number }, status: number | null) {
  const started = await startAwsRequest(row, null);
  if ("id" in started && status !== null) await endAwsRequest(started.id, status);
}

/** What a call settled to: its value, or the message it was refused with. */
const outcome = <T,>(p: Promise<T>): Promise<T | string> => p.catch((e: Error) => e.message);

/** A product of afk's own to read for, and the caller an ops manager's session would be. */
async function caller() {
  const product = await createProduct(`afk-${n()}`);
  return { productId: product.id, sessionId: crypto.randomUUID() };
}

/** What the reader recorded for one product, in order. */
async function recorded(productId: string) {
  return (await connection.db
    .prepare("SELECT session_id, read, month, operation, status, cost_cents FROM aws_reads WHERE product_id = ? ORDER BY id")
    .all(productId)) as { session_id: string; read: string; month: string | null; operation: string; status: number | null; cost_cents: number }[];
}

function withReader(o: { fetch?: typeof fetch; now?: Date } = {}) {
  setAwsReaderDeps({
    reader: () => READER,
    accountToken: async (r, ttl) => {
      asked.push({ account: `${r.namespace}/${r.serviceAccount}`, ttl });
      return "the-accounts-token";
    },
    fetch: o.fetch ?? aws(),
    now: () => o.now ?? new Date("2026-11-29T10:00:00Z"),
  });
}

describe("AWS's spend reader (AFK-10846)", () => {
  it("signs a JSON call by SigV4 as AWS's own signer does", () => {
    // The signature @smithy/signature-v4 5.7.5 gave these inputs with applyChecksum off.
    const headers = signedJsonHeaders({
      session: { accessKeyId: "ASIAFIXTURE", secretAccessKey: "fixture-secret", sessionToken: "fixture-session" },
      host: "ce.us-east-1.amazonaws.com",
      service: "ce",
      target: "AWSInsightsIndexService.GetCostAndUsage",
      payload: '{"a":1}',
      at: new Date("2026-11-29T10:00:00Z"),
    });
    expect(headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=ASIAFIXTURE/20261129/us-east-1/ce/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-security-token;x-amz-target, Signature=b12264525459c285abdc6ea72d06c84acb76b89a10931d9ea32b77ccfbb6e33b",
    );
    expect(headers).toMatchObject({ "x-amz-date": "20261129T100000Z", "x-amz-security-token": "fixture-session", "x-amz-target": "AWSInsightsIndexService.GetCostAndUsage" });
  });

  it("assumes the role on the account's token for STS, named for the session, and reads the one budget", async () => {
    withReader();
    const who = await caller();
    const read = await readBudget(who);
    const seen = {
      read,
      asked,
      sts: { host: calls[0].host, form: Object.fromEntries(new URLSearchParams(calls[0].body)) },
      budgets: { host: calls[1].host, target: calls[1].headers["x-amz-target"], authorization: calls[1].headers.authorization, body: JSON.parse(calls[1].body) },
      recorded: await recorded(who.productId),
    };
    expect(seen).toMatchObject({
      read: {
        budget: "fixture-rehearsal",
        limit: "250.0",
        actual: "12.34",
        forecast: "40.5",
        unit: "USD",
        periodStart: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T12:00:00.000Z",
      },
      asked: [{ account: "afk/afk-aws-reader", ttl: 600 }],
      sts: {
        host: "sts.us-east-1.amazonaws.com",
        form: { Action: "AssumeRoleWithWebIdentity", RoleArn: READER.roleArn, RoleSessionName: `afk-${who.sessionId}`, DurationSeconds: "900", WebIdentityToken: "the-accounts-token" },
      },
      budgets: {
        host: "budgets.amazonaws.com",
        target: "AWSBudgetServiceGateway.DescribeBudget",
        authorization: expect.stringMatching(/^AWS4-HMAC-SHA256 Credential=ASIAFIXTURE\/20261129\/us-east-1\/budgets\/aws4_request, /),
        body: { AccountId: "111111111111", BudgetName: "fixture-rehearsal" },
      },
    });
    expect(seen.recorded).toEqual([
      { session_id: who.sessionId, read: "budget", month: null, operation: "AssumeRoleWithWebIdentity", status: 200, cost_cents: 0 },
      { session_id: who.sessionId, read: "budget", month: null, operation: "DescribeBudget", status: 200, cost_cents: 0 },
    ]);
  });

  it("reads a month's cost through the billing view alone, by service and account, the largest first", async () => {
    withReader();
    const who = await caller();
    expect(await readMonth(who, "2026-11")).toEqual({
      month: "2026-11",
      unit: "USD",
      total: "5.75",
      estimated: true,
      byService: [
        { service: "Amazon Elastic Kubernetes Service", account: "222222222222", amount: "4.25" },
        { service: "Tax", account: "222222222222", amount: "1.5" },
      ],
      requests: 1,
    });
    const ce = calls.find((c) => c.host === "ce.us-east-1.amazonaws.com")!;
    expect(ce.headers["x-amz-target"]).toBe("AWSInsightsIndexService.GetCostAndUsage");
    expect(JSON.parse(ce.body)).toEqual({
      BillingViewArn: READER.billingViewArn,
      TimePeriod: { Start: "2026-11-01", End: "2026-12-01" },
      Granularity: "MONTHLY",
      Metrics: ["UnblendedCost"],
      GroupBy: [
        { Type: "DIMENSION", Key: "SERVICE" },
        { Type: "DIMENSION", Key: "LINKED_ACCOUNT" },
      ],
    });
    expect((await recorded(who.productId)).map((r) => [r.read, r.month, r.operation, r.status, r.cost_cents])).toEqual([
      ["month", "2026-11", "AssumeRoleWithWebIdentity", 200, 0],
      ["month", "2026-11", "GetCostAndUsage", 200, 1],
    ]);
  });

  it("reads this month where none is named, follows Cost Explorer's pages, and stops past five", async () => {
    const page = (token: string | null) => ({ status: 200, body: { ResultsByTime: [{ Groups: [{ Keys: ["Amazon EC2", "333333333333"], Metrics: { UnblendedCost: { Amount: "1", Unit: "USD" } } }] }], ...(token ? { NextPageToken: token } : {}) } });
    withReader({ fetch: aws({ ce: (_b, i) => page(i < 1 ? `p${i}` : null) }) });
    const ce = () => calls.filter((c) => c.host.startsWith("ce."));
    const read = await readMonth(await caller());
    const secondPage = JSON.parse(ce()[1].body).NextPageToken;
    calls.length = 0;
    withReader({ fetch: aws({ ce: (_b, i) => page(`p${i}`) }) });
    const endless = await outcome(readMonth(await caller(), "2026-10"));
    expect({ read, secondPage, endless, pagesAsked: ce().length }).toMatchObject({
      read: { month: "2026-11", total: "2.00", requests: 2, estimated: false },
      secondPage: "p0",
      endless: "Cost Explorer had more than 5 pages for 2026-10",
      pagesAsked: 5,
    });
  });

  it("refuses a Cost Explorer request past the month's cap, counting every product's and refused ones, and reads again the month after", async () => {
    const may = new Date("2031-05-20T10:00:00Z");
    withReader({ now: may });
    const other = await caller();
    for (let i = 0; i < MONTHLY_COST_REQUESTS - 1; i++) {
      await seed({ at: "2031-05-02T00:00:00.000Z", ...other, read: "month", month: "2031-04", operation: "GetCostAndUsage", costCents: 1 }, [200, 400, null][i % 3]);
    }
    // Last month's and other operations' rows don't count.
    await seed({ at: "2031-04-30T23:59:59.999Z", ...other, read: "month", month: "2031-04", operation: "GetCostAndUsage", costCents: 1 }, 200);
    await seed({ at: "2031-05-03T00:00:00.000Z", ...other, read: "budget", month: null, operation: "DescribeBudget", costCents: 0 }, 200);
    const who = await caller();
    expect(await readMonth(who, "2031-05")).toMatchObject({ requests: 1 });
    await expect(readMonth(who, "2031-05")).rejects.toThrow(/made 100 Cost Explorer requests this month, the most the Ops policy allows \(100\)/);
    expect((await recorded(who.productId)).filter((r) => r.operation === "GetCostAndUsage")).toHaveLength(1);
    // The month after, it reads again; and a read whose pages would cross the cap stops at it.
    for (let i = 0; i < MONTHLY_COST_REQUESTS - 1; i++) {
      await seed({ at: "2031-06-01T00:00:00.000Z", ...other, read: "month", month: "2031-05", operation: "GetCostAndUsage", costCents: 1 }, 200);
    }
    const paged = (_b: string, i: number) => ({ status: 200, body: { ResultsByTime: [], NextPageToken: `p${i}` } });
    calls.length = 0;
    withReader({ now: new Date("2031-06-02T00:00:00Z"), fetch: aws({ ce: paged }) });
    await expect(readMonth(who, "2031-05")).rejects.toThrow(/made 100 Cost Explorer requests this month/);
    expect(calls.filter((c) => c.host.startsWith("ce."))).toHaveLength(1);
  });

  it("lets one of two reads started together at the cap's last place reach Cost Explorer, and refuses the other before it sends", async () => {
    // Each Cost Explorer answer waits until both reads have started, so neither has answered when the other takes its place.
    let release!: () => void;
    const both = new Promise<void>((resolve) => (release = resolve));
    const answer = aws();
    const held = (async (url: string | URL | Request, init?: RequestInit) => {
      if (new URL(String(url)).host.startsWith("ce.")) await both;
      return answer(url, init);
    }) as typeof fetch;
    withReader({ now: new Date("2031-07-20T10:00:00Z"), fetch: held });
    const other = await caller();
    for (let i = 0; i < MONTHLY_COST_REQUESTS - 1; i++) {
      await seed({ at: "2031-07-02T00:00:00.000Z", ...other, read: "month", month: "2031-06", operation: "GetCostAndUsage", costCents: 1 }, 200);
    }
    const [a, b] = [await caller(), await caller()];
    let settledFirst = 0;
    const reads = [a, b].map((who) => outcome(readMonth(who, "2031-07")).finally(() => settledFirst++));
    // One read takes the last place and waits on its answer; the other is refused, and settles, before either is answered.
    await vi.waitFor(() => expect(settledFirst).toBe(1));
    release();
    const settled = await Promise.all(reads);
    const ce = calls.filter((c) => c.host.startsWith("ce."));
    expect({
      read: settled.filter((r) => typeof r !== "string").length,
      refused: settled.filter((r) => typeof r === "string"),
      costRequests: ce.length,
      rows: [(await recorded(a.productId)).length, (await recorded(b.productId)).length].sort(),
    }).toEqual({
      read: 1,
      refused: ["the reader has made 100 Cost Explorer requests this month, the most the Ops policy allows (100); it reads again from the 1st"],
      costRequests: 1,
      rows: [1, 2],
    });
  });

  it("refuses a month that isn't YYYY-MM or hasn't begun, before asking AWS anything", async () => {
    withReader();
    const who = await caller();
    const refusals = [await outcome(readMonth(who, "2026-13")), await outcome(readMonth(who, "2026-12"))];
    expect({ refusals, calls, recorded: await recorded(who.productId), december: monthPeriod("2026-12") }).toEqual({
      refusals: ["a month is YYYY-MM, not 2026-13", "2026-12 hasn't begun"],
      calls: [],
      recorded: [],
      december: { Start: "2026-12-01", End: "2027-01-01" },
    });
  });

  it("names AWS's refusal, records it, and keeps nothing of the token or the session's secret", async () => {
    withReader({ fetch: aws({ sts: () => ({ status: 403, body: { Error: { Message: "Not authorized to perform sts:AssumeRoleWithWebIdentity" } } }) }) });
    const who = await caller();
    await expect(readBudget(who)).rejects.toThrow("AWS refused the reader's token for arn:aws:iam::111111111111:role/afk/afk-fixture-aws-reader: Not authorized to perform sts:AssumeRoleWithWebIdentity");
    withReader({ fetch: aws({ ce: () => ({ status: 400, body: { __type: "AccessDeniedException", Message: "User is not authorized to perform: ce:GetCostAndUsage" } }) }) });
    const err = await readMonth(who, "2026-11").catch((e: Error) => e.message);
    expect(err).toBe("AWS refused GetCostAndUsage (400): User is not authorized to perform: ce:GetCostAndUsage");
    withReader({ fetch: (async () => { throw new Error("connect ECONNREFUSED"); }) as unknown as typeof fetch });
    await expect(readBudget(who)).rejects.toThrow("AWS gave no answer to AssumeRoleWithWebIdentity: connect ECONNREFUSED");
    const rows = await recorded(who.productId);
    expect(rows.map((r) => [r.operation, r.status, r.cost_cents])).toEqual([
      ["AssumeRoleWithWebIdentity", 403, 0],
      ["AssumeRoleWithWebIdentity", 200, 0],
      ["GetCostAndUsage", 400, 1],
      ["AssumeRoleWithWebIdentity", null, 0],
    ]);
    expect(JSON.stringify(rows) + err).not.toMatch(/the-secret|the-session|the-accounts-token/);
  });

  it("logs each read naming the session, and nothing of the credentials", async () => {
    const info = vi.spyOn(log, "info");
    withReader();
    const who = await caller();
    await readBudget(who);
    await readMonth(who, "2026-11");
    const lines = info.mock.calls.filter(([module]) => module === "aws-reader").map(([, message]) => message);
    const fields = info.mock.calls.filter(([module]) => module === "aws-reader").map(([, , f]) => f);
    expect({ lines, fields }).toEqual({
      lines: [
        `session ${who.sessionId} assumed AWS's reader; STS gave its credential a lifetime of 900 s`,
        `session ${who.sessionId} read budget fixture-rehearsal: 12.34 of 250.0 USD`,
        `session ${who.sessionId} assumed AWS's reader; STS gave its credential a lifetime of 900 s`,
        `session ${who.sessionId} read 2026-11's cost through ${READER.billingViewArn}: 5.75 USD in 1 request`,
      ],
      fields: [{ credentialLifetimeS: 900 }, undefined, { credentialLifetimeS: 900 }, undefined],
    });
    expect(JSON.stringify(info.mock.calls)).not.toMatch(/the-secret|the-session|the-accounts-token/);
  });

  it("probes the scope with one ungrouped, unscoped Cost Explorer call, reading held only from IAM's AccessDeniedException and never a figure", async () => {
    const ce = (status: number, body: unknown) => aws({ ce: () => ({ status, body }) });
    const answers: [typeof fetch, string][] = [
      [ce(400, { __type: "AccessDeniedException", Message: "User is not authorized to perform: ce:GetCostAndUsage" }), "denied"],
      [ce(400, { __type: "com.amazon.coral.service#AccessDeniedException:http://internal.amazon.com/coral/", Message: "no" }), "denied, as botocore cuts it"],
      [ce(200, { ResultsByTime: [{ Total: { UnblendedCost: { Amount: "4242.42", Unit: "USD" } } }] }), "answered"],
      [ce(400, { __type: "ThrottlingException", Message: "Rate exceeded" }), "throttled"],
      [ce(503, "Service Unavailable"), "unavailable"],
    ];
    const read: Record<string, unknown> = {};
    for (const [fetch, name] of answers) {
      withReader({ fetch });
      read[name] = await readScope(await caller());
    }
    const probe = calls.find((c) => c.host.startsWith("ce."))!;
    withReader({ fetch: aws({ sts: () => ({ status: 403, body: { Error: { Message: "Not authorized" } } }) }) });
    const who = await caller();
    const stsRefused = await outcome(readScope(who));
    withReader();
    const scoped = await caller();
    await readScope(scoped);
    expect({ read, body: JSON.parse(probe.body), stsRefused, rows: await recorded(scoped.productId) }).toEqual({
      read: {
        denied: { held: true, code: "AccessDeniedException" },
        "denied, as botocore cuts it": { held: true, code: "AccessDeniedException" },
        answered: { held: false, code: "HTTP 200" },
        throttled: { held: null, code: "ThrottlingException" },
        unavailable: { held: null, code: "HTTP 503" },
      },
      body: { TimePeriod: { Start: "2026-11-01", End: "2026-12-01" }, Granularity: "MONTHLY", Metrics: ["UnblendedCost"] },
      stsRefused: "AWS refused the reader's token for arn:aws:iam::111111111111:role/afk/afk-fixture-aws-reader: Not authorized",
      rows: [
        { session_id: scoped.sessionId, read: "scope", month: "2026-11", operation: "AssumeRoleWithWebIdentity", status: 200, cost_cents: 0 },
        { session_id: scoped.sessionId, read: "scope", month: "2026-11", operation: "GetCostAndUsage", status: 200, cost_cents: 1 },
      ],
    });
    expect(JSON.stringify(read)).not.toMatch(/4242|the-secret|the-session|the-accounts-token/);
  });

  it("counts the scope probe under the month's cap, and refuses it there before it sends", async () => {
    withReader({ now: new Date("2031-08-20T10:00:00Z") });
    const other = await caller();
    for (let i = 0; i < MONTHLY_COST_REQUESTS; i++) {
      await seed({ at: "2031-08-02T00:00:00.000Z", ...other, read: "month", month: "2031-08", operation: "GetCostAndUsage", costCents: 1 }, 200);
    }
    const refused = await outcome(readScope(await caller()));
    expect({ refused, costRequests: calls.filter((c) => c.host.startsWith("ce.")).length }).toEqual({
      refused: "the reader has made 100 Cost Explorer requests this month, the most the Ops policy allows (100); it reads again from the 1st",
      costRequests: 0,
    });
  });

  it("reads an AWS error's type as botocore does, and none from a body that isn't one", () => {
    expect([
      awsErrorType('{"__type":"AccessDeniedException"}'),
      awsErrorType('{"__type":"com.amazon.coral#ValidationException:http://x"}'),
      awsErrorType('{"message":"no type"}'),
      awsErrorType("<html>"),
    ]).toEqual(["AccessDeniedException", "ValidationException", null, null]);
  });

  it("reads the credential's lifetime from STS's expiry in epoch seconds or as a time, and none where it names none", () => {
    const now = new Date("2026-11-29T10:00:00Z");
    expect([
      credentialLifetimeS(Date.parse("2026-11-29T10:15:00Z") / 1000, now),
      credentialLifetimeS("2026-11-29T10:14:59.6Z", now),
      credentialLifetimeS(undefined, now),
      credentialLifetimeS("not a time", now),
    ]).toEqual([900, 900, null, null]);
  });

  it("serves afk's ops manager alone through aws_spend, and is refused on any product but afk or a hub that names no reader", async () => {
    withReader();
    const product = await createProduct(`afk-${n()}`);
    vi.stubEnv("AFK_HISTORY_PLATFORM", product.slug!);
    try {
      const tool = (id: string) => awsSpendTools({ productId: product.id, sessionId: id }).find((t) => t.name === "aws_spend") as TextTool;
      const ops = await createSession("product", product.id, "Ops manager", "ops_manager");
      const run = (id: string, input: object) => outcome(Promise.resolve(tool(id).run(input as never)).then((text) => JSON.parse(text) as Record<string, unknown>));
      const budget = await run(ops.id, { read: "budget" });
      const month = await run(ops.id, { read: "month", month: "2026-11" });
      const sessions = new Set((await recorded(product.id)).map((r) => r.session_id));
      const withMonth = await run(ops.id, { read: "budget", month: "2026-11" });
      const scope = await run(ops.id, { read: "scope" });
      const lead = await createSession("product", product.id, "Tech lead", "tech_lead");
      const asLead = await run(lead.id, { read: "budget" });
      vi.stubEnv("AFK_HISTORY_PLATFORM", "someone-else");
      const offAfk = await run(ops.id, { read: "budget" });
      vi.stubEnv("AFK_HISTORY_PLATFORM", product.slug!);
      setAwsReaderDeps({ reader: () => awsReaderFromEnv({}) });
      const noReader = await run(ops.id, { read: "budget" });
      expect({ budget, month, sessions, withMonth, scope, asLead, offAfk, noReader }).toMatchObject({
        budget: { actual: "12.34" },
        month: { total: "5.75" },
        sessions: new Set([ops.id]),
        withMonth: "a budget read takes no month: it reads this month's own period",
        scope: { held: false, code: "HTTP 200" },
        asLead: "only afk's ops manager reads AWS's spend as its reader",
        offAfk: "only afk's ops manager reads AWS's spend as its reader",
        noReader: "this hub's chart names no AWS reader (awsReader)",
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reads the reader from the hub chart's environment only where the role is a role's ARN, the view a billing view in its account and the account a name", () => {
    const env = {
      AFK_AWS_READER_ROLE_ARN: READER.roleArn,
      AFK_AWS_READER_BILLING_VIEW_ARN: READER.billingViewArn,
      AFK_AWS_READER_BUDGET: "fixture-rehearsal",
      AFK_AWS_READER_ACCOUNT: "afk/afk-aws-reader",
    };
    const read = (over: Record<string, string>) => awsReaderFromEnv({ ...env, ...over });
    expect([
      awsReaderFromEnv(env),
      awsReaderFromEnv({}),
      read({ AFK_AWS_READER_ROLE_ARN: "arn:aws:iam::111111111111:user/someone" }),
      read({ AFK_AWS_READER_BILLING_VIEW_ARN: "" }),
      read({ AFK_AWS_READER_BILLING_VIEW_ARN: "arn:aws:billing::999999999999:billingview/custom-fixture" }),
      read({ AFK_AWS_READER_BUDGET: "" }),
      read({ AFK_AWS_READER_ACCOUNT: "afk/Reader/x" }),
      read({ AFK_AWS_READER_ACCOUNT: "afk" }),
    ]).toEqual([
      READER,
      "this hub's chart names no AWS reader (awsReader)",
      "this hub's chart names an AWS reader whose roleArn isn't an IAM role's ARN",
      "this hub's chart names no billing view, in the role's own account, for its AWS reader",
      "this hub's chart names no billing view, in the role's own account, for its AWS reader",
      "this hub's chart names no budget for its AWS reader",
      "this hub's chart names no ServiceAccount for its AWS reader",
      "this hub's chart names no ServiceAccount for its AWS reader",
    ]);
  });
});
