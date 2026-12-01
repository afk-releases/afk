import type { KiroGrant, KiroSeatFacts } from "./domain/kiro-seat";
import { creditsCapped } from "./limit-share";
import { isKiroClaude, isKiroRunnable } from "./kiro-models";
import { kiroStubFetch, kiroStubbed } from "./kiro-stub";

/**
 * Kiro's management API (AFK-6738), as afk's server calls it for a Kiro
 * account's Check: never from a session's pod, and never taking a turn
 * (the Architecture's Kiro, AFK-6728). Three calls, each AWS JSON 1.0 to
 * `https://management.<region>.kiro.dev/`, named by `x-amz-target`, with the
 * seat's API key as a bearer and `tokentype: API_KEY`, as kiro-cli sends it
 * (AFK-6713's record, doc 1e3f842a):
 * - `AmazonCodeWhispererService.GetProfile`: whether the key signs in at all;
 * - `KiroControlPlaneBearerService.ListAvailableModels`: the seat's models, which
 *   the sweep also reads beside the credits (`readKiroModels`, AFK-7346);
 * - `KiroControlPlaneBearerService.GetUsageLimits`: its credits, which AFK-6742
 *   reads as the account's usage window (`readKiroUsage`), on the sweep's
 *   schedule and after a failed turn.
 *
 * Both catalogue calls name the origin `KIRO_CLI`, as kiro-cli 3.x's engine
 * (the one sessions run) does: Kiro answers the older origin `CLI` with an
 * older list of models, which has no Opus (AFK-6744).
 *
 * `ListAvailableProfiles` refuses an API key ("Unsupported token type"), so
 * GetProfile names no profile ARN. The request shapes were read from
 * kiro-cli 3.2.1 and answered by Kiro with a placeholder key on 11 Nov 2026;
 * the answers' field names were not seen with a real key, so each is read
 * loosely, bar a model's effort levels and the credits, read where kiro-cli
 * 3.x's engine reads them (AFK-8601, AFK-6744), and a body this can't read is said as such, never as a seat with
 * no models. On a tier and in the suite every call goes to the stand-in
 * (`kiro-stub.ts`) instead.
 */

/** One model the seat serves, with the effort levels it takes (none where Kiro lists none). */
export interface KiroModel {
  id: string;
  efforts: string[];
}

/** What a Kiro seat answered. */
export interface KiroSeat {
  /** Every model ListAvailableModels listed, Claude's or not. */
  listed: number;
  /** Its Claude models (the plan's decision 17), in Kiro's order. */
  claude: KiroModel[];
  /** What a Kiro account may run on it: its Claude models, and Auto where it lists it (AFK-9120), in Kiro's order. */
  runs: KiroModel[];
  /** Its month of credits, where GetUsageLimits said it in a shape afk reads (AFK-6742). */
  usage: KiroUsage | null;
}

/** Kiro refused the key itself: an AccessDeniedException, or a 401 or 403. */
export class KiroRefused extends Error {
  readonly kiroRefused = true;
}

/** Kiro answered, but not in a shape afk reads, or not at all. */
export class KiroUnanswered extends Error {}

const TARGETS = {
  profile: "AmazonCodeWhispererService.GetProfile",
  models: "KiroControlPlaneBearerService.ListAvailableModels",
  usage: "KiroControlPlaneBearerService.GetUsageLimits",
  profiles: "AmazonCodeWhispererService.ListAvailableProfiles",
} as const;

/** The client afk's calls speak as: kiro-cli's engine, whose catalogue and credits sessions use. */
const ORIGIN = "KIRO_CLI";

/** How long one call may take: Check answers a person waiting in the dialog. */
const CALL_MS = 10_000;

/** The management host for a profile's Region: only that Region's, never us-east-1's (the Security lead's term 6). */
export function kiroManagementUrl(region: string): string {
  return `https://management.${region}.kiro.dev/`;
}

type Fetch = typeof fetch;

/**
 * What a call is made with: a seat's API key, or a sign-in (AFK-8027): the
 * hour's access token of its holder and the profile it picked. A sign-in
 * sends no `tokentype`, which Kiro answers `Invalid token` on one, and puts
 * the profile's ARN in each body, which a key implies (AFK-7462's record).
 */
export type KiroCredential = string | { accessToken: string; profileArn: string };

async function call(cred: KiroCredential, region: string, target: string, body: Record<string, unknown>, doFetch: Fetch): Promise<Record<string, unknown>> {
  const signIn = typeof cred === "string" ? null : cred;
  let res: Response;
  try {
    res = await doFetch(kiroManagementUrl(region), {
      method: "POST",
      headers: {
        "content-type": "application/x-amz-json-1.0",
        "x-amz-target": target,
        authorization: `Bearer ${signIn ? signIn.accessToken : cred}`,
        ...(signIn ? {} : { tokentype: "API_KEY" }),
      },
      body: JSON.stringify(signIn && target !== TARGETS.profiles ? { ...body, profileArn: signIn.profileArn } : body),
      signal: AbortSignal.timeout(CALL_MS),
    });
  } catch (e) {
    throw new KiroUnanswered(`Kiro didn't answer in ${region} (${e instanceof Error ? e.message : String(e)})`);
  }
  const text = await res.text().catch(() => "");
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    // Read below as an answer afk can't read.
  }
  const said = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  const type = typeof said?.__type === "string" ? said.__type : "";
  const message = typeof said?.message === "string" ? said.message : typeof said?.Message === "string" ? said.Message : "";
  if (res.status === 401 || res.status === 403 || /AccessDenied|Unauthorized/.test(type)) {
    throw new KiroRefused(message || `HTTP ${res.status}`);
  }
  if (!res.ok) throw new KiroUnanswered(`Kiro answered ${res.status}${message ? `: ${message}` : ""}`);
  if (!said) throw new KiroUnanswered("Kiro's answer wasn't JSON");
  return said;
}

/** A listed model's ID, however Kiro names the field. */
function modelIdOf(m: Record<string, unknown>): string | null {
  for (const k of ["modelId", "id", "modelName"]) if (typeof m[k] === "string" && m[k]) return m[k] as string;
  return null;
}

/**
 * Where a listed model's `additionalModelRequestFieldsSchema` names its effort
 * levels, in the order kiro-cli 3.x's engine looks (its `parseEffortLevels`,
 * AFK-8601): Claude's under `output_config`, other providers' under `reasoning`.
 */
const EFFORT_PATHS = ["output_config", "reasoning"] as const;

/**
 * A listed model's effort levels, read as kiro-cli 3.x's engine reads them:
 * the `enum` of `properties.<path>.properties.effort` in the model's
 * `additionalModelRequestFieldsSchema`, a JSON Schema object, at the first
 * of {@link EFFORT_PATHS} that has one. None where the model has no schema.
 */
export function effortsOf(m: Record<string, unknown>): string[] {
  const schema = m.additionalModelRequestFieldsSchema;
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return [];
  const at = (o: unknown, k: string): unknown => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined);
  for (const path of EFFORT_PATHS) {
    const levels = at(at(at(at(at(schema, "properties"), path), "properties"), "effort"), "enum");
    if (Array.isArray(levels) && levels.length > 0) return levels.filter((e): e is string => typeof e === "string");
  }
  return [];
}

/**
 * Ask a seat, in this order, whether its key signs in, what it serves and
 * what it has used. Throws `KiroRefused` where Kiro refuses the key, and
 * `KiroUnanswered` where it doesn't answer or answers what afk can't read.
 */
export async function readKiroSeat(key: KiroCredential, region: string, fetchImpl: Fetch = fetch): Promise<KiroSeat> {
  const doFetch = kiroStubbed() ? kiroStubFetch : fetchImpl;
  // A sign-in names its profile already, so its first call is the catalogue's (AFK-8027): GetProfile is a key's.
  if (typeof key === "string") await call(key, region, TARGETS.profile, {}, doFetch);
  const { listed, claude, runs } = await listModels(key, region, doFetch);
  const usage = kiroUsageOf(await call(key, region, TARGETS.usage, { origin: ORIGIN }, doFetch));
  return { listed, claude, runs, usage };
}

/**
 * What a Kiro account may run on a seat, from ListAvailableModels alone
 * (AFK-7346): its Claude models, and Auto where it lists it (AFK-9120). What
 * the sweep's credits reading reads beside the credits, so an alias follows
 * the seat's newest. Throws as `readKiroSeat` does.
 */
export async function readKiroModels(key: KiroCredential, region: string, fetchImpl: Fetch = fetch): Promise<KiroModel[]> {
  return (await listModels(key, region, kiroStubbed() ? kiroStubFetch : fetchImpl)).runs;
}

/** One model as ListAvailableModels lists it, Claude's or not (AFK-8575): its ID, and the name Kiro gives it where it gives one. */
export interface KiroListed {
  id: string;
  name: string;
}

/**
 * Every model a seat lists, Auto and models that aren't Claude's included,
 * in Kiro's order (AFK-8575): what the Runs on line offers a todo pinned to
 * the seat, and nothing else. Throws as `readKiroSeat` does.
 */
export async function readKiroListed(key: KiroCredential, region: string, fetchImpl: Fetch = fetch): Promise<KiroListed[]> {
  return (await listModels(key, region, kiroStubbed() ? kiroStubFetch : fetchImpl)).all;
}

async function listModels(key: KiroCredential, region: string, doFetch: Fetch): Promise<{ listed: number; claude: KiroModel[]; runs: KiroModel[]; all: KiroListed[] }> {
  const models: Record<string, unknown>[] = [];
  // Every page Kiro gives, so no model past a count of pages goes unoffered (AFK-8997); a token it gave already
  // would only list the same page again, so it ends the read.
  const seen = new Set<string>();
  let next: string | undefined;
  for (;;) {
    const said = await call(key, region, TARGETS.models, { origin: ORIGIN, ...(next ? { nextToken: next } : {}) }, doFetch);
    if (!Array.isArray(said.models)) throw new KiroUnanswered("Kiro answered, but afk couldn't read its list of models");
    models.push(...said.models.filter((m): m is Record<string, unknown> => !!m && typeof m === "object"));
    next = typeof said.nextToken === "string" && said.nextToken ? said.nextToken : undefined;
    if (!next || seen.has(next)) break;
    seen.add(next);
  }
  const runs: KiroModel[] = [];
  const all: KiroListed[] = [];
  for (const m of models) {
    const id = modelIdOf(m);
    if (!id) continue;
    all.push({ id, name: typeof m.modelName === "string" && m.modelName && m.modelName !== id ? m.modelName : id });
    if (isKiroRunnable(id)) runs.push({ id, efforts: effortsOf(m) });
  }
  if (models.length > 0 && models.every((m) => !modelIdOf(m))) throw new KiroUnanswered("Kiro answered, but afk couldn't read its models' IDs");
  return { listed: models.length, claude: runs.filter((m) => isKiroClaude(m.id)), runs, all };
}

/** A seat's month of credits, as GetUsageLimits said it (AFK-6742). */
export interface KiroUsage {
  /** Credits used this month. */
  used: number;
  /** The month's allowance; null where the seat has no cap (`KIRO_NO_CAP`). */
  limit: number | null;
  /** When the month resets, as an ISO instant. */
  resetsAt: string;
  /** What else Kiro said of the seat (AFK-10905); absent where it said none of it. */
  seat?: KiroSeatFacts;
}


const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : null);

/** A reset however Kiro writes it: epoch seconds or milliseconds, or an ISO string. */
function instantOf(v: unknown): string | null {
  const n = num(v);
  if (n !== null) return new Date(n < 1e12 ? n * 1000 : n).toISOString();
  if (typeof v === "string" && Number.isFinite(Date.parse(v))) return new Date(v).toISOString();
  return null;
}

/**
 * The credits in a GetUsageLimits answer, read as kiro-cli 3.x's engine reads
 * them (its `transformUsageLimits`, AFK-6744): the `usageBreakdownList` entry
 * whose `resourceType` is `CREDIT` (else one whose `unit` names credits, else
 * the only one), its usage (`currentUsageWithPrecision`, `currentUsage`) and
 * allowance (`usageLimitWithPrecision`, `usageLimit`), and the reset on the
 * entry or the answer (`nextDateReset`). An allowance of `KIRO_NO_CAP` or
 * more is no cap (`creditsCapped`), as the engine's `hasLimit` reads it. The answer's `limits` list is the
 * older per-feature meter (`AGENTIC_REQUEST` and the like), never credits.
 * Null where it holds no such figures.
 */
export function kiroUsageOf(said: Record<string, unknown>): KiroUsage | null {
  const entries = (Array.isArray(said.usageBreakdownList) ? said.usageBreakdownList : []).filter((e): e is Record<string, unknown> => !!e && typeof e === "object");
  const credit =
    entries.find((e) => e.resourceType === "CREDIT") ?? entries.find((e) => /credit/i.test(String(e.unit ?? ""))) ?? (entries.length === 1 ? entries[0] : undefined);
  if (!credit) return null;
  const used = num(credit.currentUsageWithPrecision) ?? num(credit.currentUsage);
  const limit = num(credit.usageLimitWithPrecision) ?? num(credit.usageLimit);
  const resetsAt = instantOf(credit.nextDateReset) ?? instantOf(said.nextDateReset);
  if (used === null || limit === null || limit <= 0 || resetsAt === null) return null;
  return { used, limit: creditsCapped(limit) ? limit : null, resetsAt, ...seatOf(said, credit) };
}

const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v : undefined);
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** An object of only the fields that hold something, or undefined where none does. */
function kept<T extends object>(o: T): T | undefined {
  const out = Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null)) as T;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** A figure Kiro gave, or undefined where it gave none it could read. */
const opt = (v: unknown): number | undefined => num(v) ?? undefined;

function grantOf(g: Record<string, unknown>, expiry: unknown): KiroGrant {
  return {
    currentUsage: opt(g.currentUsage),
    currentUsageWithPrecision: opt(g.currentUsageWithPrecision),
    usageLimit: opt(g.usageLimit),
    usageLimitWithPrecision: opt(g.usageLimitWithPrecision),
    expiresAt: instantOf(expiry) ?? undefined,
  };
}

/** Each entry of a list Kiro gave, read and kept where it holds anything; undefined where none does. */
function grantsOf<T extends object>(v: unknown, read: (e: Record<string, unknown>) => T): T[] | undefined {
  const list = (Array.isArray(v) ? v : []).flatMap((e) => {
    const k = obj(e) ? kept(read(obj(e)!)) : undefined;
    return k ? [k] : [];
  });
  return list.length > 0 ? list : undefined;
}

/** `subscriptionInfo` as Kiro gave it, or undefined. */
function subscriptionOf(said: Record<string, unknown>): KiroSeatFacts["subscription"] {
  const sub = obj(said.subscriptionInfo) ?? {};
  return kept({ type: text(sub.type), subscriptionTitle: text(sub.subscriptionTitle), overageCapability: text(sub.overageCapability), upgradeCapability: text(sub.upgradeCapability) });
}

/**
 * What else the answer says of the seat (AFK-10905): its subscription and
 * overage, and on the credit entry its overage figures, its pooling and
 * the trial, bonus and add-on grants beside its allowance. `seat` is absent
 * where the answer holds none of it.
 */
function seatOf(said: Record<string, unknown>, credit: Record<string, unknown>): { seat?: KiroSeatFacts } {
  const trial = obj(credit.freeTrialInfo) ?? {};
  const seat = kept<KiroSeatFacts>({
    subscription: subscriptionOf(said),
    overageStatus: text(obj(said.overageConfiguration)?.overageStatus),
    currentOverages: opt(credit.currentOverages),
    currentOveragesWithPrecision: opt(credit.currentOveragesWithPrecision),
    overageRate: opt(credit.overageRate),
    overageCharges: opt(credit.overageCharges),
    overageCap: opt(credit.overageCap),
    overageCapWithPrecision: opt(credit.overageCapWithPrecision),
    currency: text(credit.currency),
    dimensionType: text(credit.dimensionType),
    freeTrial: kept({ ...grantOf(trial, trial.freeTrialExpiry), status: text(trial.freeTrialStatus) }),
    bonuses: grantsOf(credit.bonuses, (b) => ({ ...grantOf(b, b.expiresAt), status: text(b.status), name: text(b.displayName) })),
    addOns: grantsOf(credit.overageCredits, (p) => grantOf(p, p.expiresAt)),
  });
  return seat ? { seat } : {};
}

/** Whether a seat has used its month's allowance: never, where it has no cap. */
export function creditsUsedUp(usage: KiroUsage): boolean {
  return usage.limit !== null && usage.used >= usage.limit;
}

/**
 * A seat's month of credits, from GetUsageLimits alone (AFK-6742): what the
 * sweep and a failed turn read. Throws `KiroRefused` where Kiro refuses the
 * key, and `KiroUnanswered` where the answer holds no credits afk can read.
 */
export async function readKiroUsage(key: KiroCredential, region: string, fetchImpl: Fetch = fetch): Promise<KiroUsage> {
  const doFetch = kiroStubbed() ? kiroStubFetch : fetchImpl;
  const said = await call(key, region, TARGETS.usage, { origin: ORIGIN }, doFetch);
  const usage = kiroUsageOf(said);
  if (!usage) throw new KiroUnanswered("Kiro answered, but afk couldn't read the seat's credits");
  return usage;
}

/** One Kiro profile a sign-in reaches (AFK-8027): its ARN, its name, and the Region its hosts are in. */
export interface KiroProfile {
  arn: string;
  name: string;
  region: string;
}

/**
 * The Regions Kiro's profiles are listed in, in the order kiro-cli asks
 * (AFK-7462's record): us-east-1 first, then eu-central-1. A sign-in names
 * no Region of Kiro's, so its profile is found by asking each.
 */
export const KIRO_PROFILE_REGIONS = ["us-east-1", "eu-central-1"] as const;

/** A profile's Region, from its ARN (`arn:aws:codewhisperer:<region>:<account>:profile/<id>`); null where it names none. */
export function profileRegionOf(arn: string): string | null {
  const region = arn.split(":")[3] ?? "";
  return /^[a-z]{2}(-gov)?-[a-z]+-\d$/.test(region) ? region : null;
}

/**
 * Every Kiro profile a sign-in's access token reaches (AFK-8027), by
 * `ListAvailableProfiles` in each of {@link KIRO_PROFILE_REGIONS}. A Region
 * that refuses the token counts as one with no profile there, unless every
 * Region refuses it, when the first refusal is thrown: that is the sign-in
 * itself refused, or device flow turned off for the profile.
 */
export async function listKiroProfiles(accessToken: string, fetchImpl: Fetch = fetch): Promise<KiroProfile[]> {
  const doFetch = kiroStubbed() ? kiroStubFetch : fetchImpl;
  const out: KiroProfile[] = [];
  const refused: KiroRefused[] = [];
  for (const region of KIRO_PROFILE_REGIONS) {
    let said: Record<string, unknown>;
    try {
      said = await call({ accessToken, profileArn: "" }, region, TARGETS.profiles, {}, doFetch);
    } catch (e) {
      if (e instanceof KiroRefused) {
        refused.push(e);
        continue;
      }
      throw e;
    }
    for (const p of Array.isArray(said.profiles) ? said.profiles : []) {
      if (!p || typeof p !== "object") continue;
      const { arn, profileName } = p as Record<string, unknown>;
      const at = typeof arn === "string" ? profileRegionOf(arn) : null;
      if (typeof arn === "string" && at && !out.some((o) => o.arn === arn)) out.push({ arn, name: typeof profileName === "string" && profileName ? profileName : arn, region: at });
    }
  }
  if (refused.length === KIRO_PROFILE_REGIONS.length) throw refused[0];
  return out;
}
