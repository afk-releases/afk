import { IDC_STANDIN_PREFIX, IDC_STANDIN_PROFILE_ARN, idcStandinEnding } from "./idc-stub";

/**
 * Kiro's management API as a tier and the suite see it (AFK-6738), since no
 * tier holds a real Kiro key: what `kiro-management.ts` calls in place of
 * `management.<region>.kiro.dev` where `kiroStubbed()`, as `vercel-stub.ts`
 * stands in for Vercel.
 *
 * It answers only the three calls Check makes, in the shapes Kiro does as
 * far as AFK-6713 and this todo saw them. A key starting `ksk_standin` signs
 * in to a seat in any Region, serving four Claude models and one GPT model,
 * so a Check shows the Claude filter; any other key is refused with Kiro's
 * own `Invalid token`. Three keys are scripted seats of their own
 * (AFK-10905): `KIRO_STANDIN_KEY` a Pro seat with trial credits and two
 * add-on packs, `KIRO_STANDIN_POOLED_KEY` a pooled seat, and
 * `KIRO_STANDIN_UNCAPPED_KEY` a seat with overage on. An access token from the stand-in Identity Center
 * (`idc-stub.ts`, AFK-8027) signs in to the same seat, as a sign-in does.
 */

/** A key the stand-in accepts. */
export const KIRO_STANDIN_KEY = "ksk_standin_fixture_key";

/** A Kiro token file holding the stand-in's key, as a tier's seed writes one. */
export const kiroStandinFileBody = () => `${JSON.stringify({ apiKey: KIRO_STANDIN_KEY })}\n`;

/**
 * A key the stand-in accepts for a seat with no cap (AFK-7193): its
 * GetUsageLimits answers Kiro's no-cap allowance, 999999, with 32.28 credits
 * used, as Dev Squad's seat with overage on did, unless a test sets the usage.
 */
export const KIRO_STANDIN_UNCAPPED_KEY = "ksk_standin_uncapped_key";

/** A key the stand-in accepts for a pooled seat (AFK-10905), a team's: 140 of 500 credits, and no overage, since pooling has none. */
export const KIRO_STANDIN_POOLED_KEY = "ksk_standin_pooled_key";

/**
 * A listed model's `additionalModelRequestFieldsSchema` naming its effort
 * levels and default, as Kiro gives one (AFK-8601): a JSON Schema object,
 * the levels the `enum` of `effort` under `output_config` for Claude's
 * models and under `reasoning` for others, as kiro-cli 3.x's engine reads it.
 */
function effortSchema(path: "output_config" | "reasoning", levels: string[], fallback: string) {
  return { type: "object", properties: { [path]: { type: "object", properties: { effort: { type: "string", enum: levels, default: fallback } } } } };
}

const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

/** The stand-in seat's models, as ListAvailableModels lists them. */
export const KIRO_STANDIN_MODELS: { modelId: string; modelName: string; rateMultiplier: number; additionalModelRequestFieldsSchema?: Record<string, unknown> }[] = [
  { modelId: "auto", modelName: "Auto", rateMultiplier: 1 },
  { modelId: "claude-opus-5.5", modelName: "Claude Opus 5.5", rateMultiplier: 2, additionalModelRequestFieldsSchema: effortSchema("output_config", CLAUDE_EFFORTS, "high") },
  { modelId: "claude-sonnet-5.5", modelName: "Claude Sonnet 5.5", rateMultiplier: 1.3, additionalModelRequestFieldsSchema: effortSchema("output_config", CLAUDE_EFFORTS, "high") },
  { modelId: "claude-haiku-5.5", modelName: "Claude Haiku 5.5", rateMultiplier: 0.06, additionalModelRequestFieldsSchema: effortSchema("output_config", CLAUDE_EFFORTS, "high") },
  { modelId: "claude-sonnet-4.5", modelName: "Claude Sonnet 4.5", rateMultiplier: 1.3 },
  { modelId: "gpt-5.6-terra", modelName: "GPT-5.6 Terra", rateMultiplier: 2.2, additionalModelRequestFieldsSchema: effortSchema("reasoning", ["none", "low", "medium", "high", "max"], "medium") },
];

/** The stand-in seat's month of credits (AFK-6742): used, allowance, and a reset, by default the first of next month in UTC. */
export interface StandinUsage {
  used: number;
  limit: number;
  resetsAt?: string;
}

const USAGE = Symbol.for("afk.kiro-stub.usage");
type UsageGlobal = typeof globalThis & { [USAGE]?: StandinUsage };

/** Set what the stand-in's GetUsageLimits answers, as a test or a tier's seed scripts a seat's credits; null puts back 22 of 500. */
export function setKiroStandinUsage(usage: StandinUsage | null): void {
  (globalThis as UsageGlobal)[USAGE] = usage ?? undefined;
}

function standinUsage(key: string): Required<StandinUsage> {
  const u =
    (globalThis as UsageGlobal)[USAGE] ??
    (key === KIRO_STANDIN_UNCAPPED_KEY ? { used: 32.28, limit: 999_999 } : key === KIRO_STANDIN_POOLED_KEY ? { used: 140, limit: 500 } : { used: 22, limit: 500 });
  const now = new Date();
  return { used: u.used, limit: u.limit, resetsAt: u.resetsAt ?? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString() };
}

const DAY_MS = 86_400_000;

/**
 * What each scripted seat's GetUsageLimits says of it beside its credits
 * (AFK-10905), in the fields kiro-cli 3.2.1's engine reads: its
 * `subscriptionInfo` and `overageConfiguration`, and the credit entry's
 * own. Every other key answers as the Pro seat. Each carries a `userInfo`,
 * as Kiro's answer does, which afk never reads. Expiries are days from the
 * start of today in UTC, so a day's readings repeat and store one row.
 */
function standinSeat(key: string, now: number): { answer: Record<string, unknown>; entry: Record<string, unknown> } {
  const today = now - (now % DAY_MS);
  const at = (days: number) => (today + days * DAY_MS) / 1000;
  const userInfo = { userId: "standin-seat-holder", email: "seat-holder@acme.test" };
  if (key === KIRO_STANDIN_POOLED_KEY) {
    return {
      answer: { subscriptionInfo: { subscriptionTitle: "Kiro Team", type: "KIRO_TEAM" }, userInfo },
      entry: { dimensionType: "POOLED" },
    };
  }
  if (key === KIRO_STANDIN_UNCAPPED_KEY) {
    return {
      answer: { subscriptionInfo: { subscriptionTitle: "Kiro Pro", type: "KIRO_PRO", overageCapability: "OVERAGE_CAPABLE" }, overageConfiguration: { overageStatus: "ENABLED" }, userInfo },
      entry: { dimensionType: "NON_POOLED", currentOverages: 0, currentOveragesWithPrecision: 0, overageRate: 0.04, overageCharges: 0 },
    };
  }
  return {
    answer: { subscriptionInfo: { subscriptionTitle: "Kiro Pro", type: "KIRO_PRO", overageCapability: "OVERAGE_CAPABLE", upgradeCapability: "UPGRADE_CAPABLE" }, overageConfiguration: { overageStatus: "DISABLED" }, userInfo },
    entry: {
      dimensionType: "NON_POOLED",
      currentOverages: 0,
      overageRate: 0.04,
      freeTrialInfo: { freeTrialStatus: "ACTIVE", freeTrialExpiry: at(365), currentUsage: 0, currentUsageWithPrecision: 0, usageLimit: 500, usageLimitWithPrecision: 500 },
      overageCredits: [
        { currentUsage: 25, usageLimit: 125, expiresAt: at(37) },
        { currentUsage: 0, usageLimit: 125, expiresAt: at(300) },
      ],
    },
  };
}

/** Whether Kiro is the stand-in here: on a tier and in the suite, as Vercel's is, and nowhere else. */
export function kiroStubbed(): boolean {
  return process.env.AFK_TIER === "1" || !!process.env.VITEST;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/x-amz-json-1.0" } });

export const kiroStubFetch: typeof fetch = async (input, init) => {
  const headers = new Headers(init?.headers);
  const key = (headers.get("authorization") ?? "").replace(/^Bearer /, "");
  if (!key) return json(400, { __type: "com.amazon.kiro.controlplane#AccessDeniedException", message: "Missing bearer token" });
  const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>;
  // A sign-in from the stand-in Identity Center (AFK-8027), held as Kiro holds one: refused with `tokentype` on, and
  // answered `Invalid profileArn.` on any call but ListAvailableProfiles whose body lacks its profile (AFK-7462's record).
  if (key.startsWith(IDC_STANDIN_PREFIX)) {
    if (headers.get("tokentype")) return json(400, { __type: "com.amazon.kiro.controlplane#AccessDeniedException", message: "Invalid token" });
    const ending = idcStandinEnding(key);
    const target = headers.get("x-amz-target");
    if (target === "AmazonCodeWhispererService.ListAvailableProfiles") {
      if (ending === "deviceoff") return json(400, { __type: "com.amazon.kiro.controlplane#AccessDeniedException", message: "Device flow sign-in is turned off for this profile" });
      const region = /^https:\/\/management\.([a-z0-9-]+)\.kiro\.dev\//.exec(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)?.[1];
      const profiles = ending === "noprofile" || region !== "eu-central-1" ? [] : [{ arn: IDC_STANDIN_PROFILE_ARN, profileName: "Stand-in seat", status: "ACTIVE" }];
      return json(200, { profiles });
    }
    if (body.profileArn !== IDC_STANDIN_PROFILE_ARN) return json(400, { __type: "com.amazon.kiro.controlplane#ValidationException", message: "Invalid profileArn." });
  } else if (!key.startsWith("ksk_standin")) return json(400, { __type: "com.amazon.kiro.controlplane#AccessDeniedException", message: "Invalid token" });
  switch (headers.get("x-amz-target")) {
    case "AmazonCodeWhispererService.GetProfile":
      return json(200, { profile: { arn: "arn:aws:codewhisperer:eu-central-1:000000000000:profile/STANDIN", profileName: "Stand-in seat", status: "ACTIVE" } });
    case "KiroControlPlaneBearerService.ListAvailableModels":
      if (!body.origin) return json(400, { __type: "com.amazon.kiro.controlplane#ValidationException", message: "1 validation error detected: Value null at 'origin' failed to satisfy constraint: Member must not be null" });
      // The older origin `CLI` is served the older list, with no Opus (AFK-6744).
      return json(200, { models: body.origin === "KIRO_CLI" ? KIRO_STANDIN_MODELS : KIRO_STANDIN_MODELS.filter((m) => !m.additionalModelRequestFieldsSchema), defaultModel: { modelId: "auto" } });
    case "KiroControlPlaneBearerService.GetUsageLimits":
    {
      // As kiro-cli 3.x's engine reads it: the older per-feature `limits`, and credits in `usageBreakdownList`.
      const u = standinUsage(key);
      const seat = standinSeat(key, Date.now());
      return json(200, {
        limits: [{ type: "AGENTIC_REQUEST", currentUsage: 0, totalUsageLimit: 0, percentUsed: 0 }],
        usageBreakdownList: [
          { resourceType: "CREDIT", unit: "CREDIT", displayName: "Credit", displayNamePlural: "Credits", currentUsage: Math.floor(u.used), currentUsageWithPrecision: u.used, usageLimit: Math.floor(u.limit), usageLimitWithPrecision: u.limit, currency: "USD", ...seat.entry },
        ],
        nextDateReset: Date.parse(u.resetsAt) / 1000,
        ...seat.answer,
      });
    }
    default:
      return json(400, { __type: "com.amazon.kiro.controlplane#UnknownOperationException", message: "Unknown operation" });
  }
};
