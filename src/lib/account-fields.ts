import { ACCOUNT_PROVIDERS, type AccountProvider, BEDROCK_RESIDENCIES, type BedrockResidency, isAccountProvider, KIRO_CREDIT_PRICE, type ModelMove, type ModelPin, PROVIDERS, type ProviderSettings, providerMapsModels } from "./domain/clients";
import { aliasFamily } from "./kiro-models";

/**
 * What a request may say about an account's shape (AFK-839), read loosely
 * and checked once, for the add route, the replace route and Check alike.
 * Secrets are read by `readPastedSecret`; this is everything else.
 */

/**
 * The providers the API takes: every one. Settings offers fewer
 * (`OFFERED_PROVIDERS`): Agent Platform is taken here, so the integration
 * tier can run one, but not offered until it is proved (AFK-1073).
 */
export const API_PROVIDERS: readonly AccountProvider[] = ACCOUNT_PROVIDERS.filter((p) => PROVIDERS[p].api);

export function readProvider(raw: unknown): { provider: AccountProvider } | { error: string } {
  const provider = raw === undefined ? "subscription" : raw;
  if (!isAccountProvider(provider) || !API_PROVIDERS.includes(provider)) {
    return { error: `provider must be one of ${API_PROVIDERS.join(", ")}` };
  }
  return { provider };
}

const SLUG = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
/** A Kiro profile's Region, which names its hosts (`management.<region>.kiro.dev`), so nothing but an AWS Region's shape. */
const KIRO_REGION = /^[a-z]{2}(-[a-z]+)+-\d$/;
/** A model Kiro serves that a Kiro account may map to: Claude's only (the plan's decision 17). Auto runs from a dial, never the map (AFK-9120). */
const KIRO_CLAUDE = /^claude-/;
/** A model ID, which may end in a context-window tag: `claude-fable-5-1[1m]` (AFK-2987). */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]*(\[[A-Za-z0-9]+\])?$/;
const WORKLOAD_PROVIDER = /^projects\/\d+\/locations\/global\/workloadIdentityPools\/[a-z0-9-]+\/providers\/[a-z0-9-]+$/;
const SERVICE_ACCOUNT = /^[a-z0-9-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com$/;
const ROLE_ARN = /^arn:aws[a-z-]*:iam::\d{12}:role\/[\w+=,.@\/-]+$/;
const TRUST_ANCHOR_ARN = /^arn:aws[a-z-]*:rolesanywhere:[a-z0-9-]+:\d{12}:trust-anchor\/[0-9a-f-]+$/;
const PROFILE_ARN = /^arn:aws[a-z-]*:rolesanywhere:[a-z0-9-]+:\d{12}:profile\/[0-9a-f-]+$/;

/** The provider's settings: only the fields it has, each one unbroken string. */
export function readProviderSettings(provider: AccountProvider, raw: unknown): { settings: ProviderSettings } | { error: string } {
  const body = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const field = (k: string) => (typeof body[k] === "string" ? (body[k] as string).trim() : "");
  const settings: ProviderSettings = {};
  if (provider === "bedrock" || provider === "vertex") {
    const region = field("region");
    if (!region) return { error: "Pick the Region its sessions run in." };
    if (!SLUG.test(region)) return { error: "That Region isn't a Region's name." };
    settings.region = region;
  }
  if (provider === "vertex") {
    const project = field("project");
    if (!project || !SLUG.test(project)) return { error: "Give the Google Cloud project's ID." };
    settings.project = project;
  }
  // A keyless account's trust (AFK-1073): optional here, since an account
  // with a key has none, and required at spawn, which names what's missing.
  if (provider === "vertex") {
    const wp = field("workloadProvider").replace(/^\/\/iam\.googleapis\.com\//, "");
    if (wp) {
      if (!WORKLOAD_PROVIDER.test(wp)) {
        return { error: "Give the Workload Identity provider's full name: projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<id>." };
      }
      settings.workloadProvider = wp;
    }
    const sa = field("serviceAccount");
    if (sa) {
      if (!SERVICE_ACCOUNT.test(sa)) return { error: "That isn't a service account's email." };
      settings.serviceAccount = sa;
    }
  }
  if (provider === "bedrock") {
    const role = field("roleArn");
    if (role) {
      if (!ROLE_ARN.test(role)) return { error: "Give the IAM role's ARN: arn:aws:iam::<account>:role/<name>." };
      settings.roleArn = role;
    }
    // An IAM Roles Anywhere account's trust (AFK-2634), beside its role: optional here as a keyless one's is.
    const anchor = field("trustAnchorArn");
    if (anchor) {
      if (!TRUST_ANCHOR_ARN.test(anchor)) return { error: "Give the trust anchor's ARN: arn:aws:rolesanywhere:<region>:<account>:trust-anchor/<id>." };
      settings.trustAnchorArn = anchor;
    }
    const profile = field("profileArn");
    if (profile) {
      if (!PROFILE_ARN.test(profile)) return { error: "Give the profile's ARN: arn:aws:rolesanywhere:<region>:<account>:profile/<id>." };
      settings.profileArn = profile;
    }
    // Where its calls may go (AFK-2152): unset is Geography, the default.
    const residency = field("residency");
    if (residency) {
      if (!(BEDROCK_RESIDENCIES as readonly string[]).includes(residency)) {
        return { error: `Residency must be one of ${BEDROCK_RESIDENCIES.join(", ")}.` };
      }
      settings.residency = residency as BedrockResidency;
    }
  }
  if (provider === "foundry") {
    const resource = field("resource");
    if (!resource || !SLUG.test(resource)) return { error: "Give the Foundry resource's name." };
    settings.resource = resource;
  }
  if (provider === "kiro") {
    // The Region the seat's Kiro profile is in (AFK-6738), whose management and runtime hosts it reaches.
    const region = field("region");
    if (!region) return { error: "Give the Region the Kiro profile is in." };
    if (!KIRO_REGION.test(region)) return { error: "That Region isn't a Region's name." };
    settings.region = region;
    const raw = body.creditPrice;
    const price = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw.trim()) : KIRO_CREDIT_PRICE;
    if (!Number.isFinite(price) || price <= 0 || price > 10) return { error: "Give the price per credit in dollars, such as 0.04." };
    settings.creditPrice = price;
  }
  return { settings };
}

/**
 * The model map: first-party ID to the provider's ID, both unbroken strings
 * that may end in a context-window tag, blanks dropped. Empty for a provider
 * that serves first-party IDs.
 */
export function readModelMap(provider: AccountProvider, raw: unknown): { modelMap: Record<string, string> } | { error: string } {
  if (!providerMapsModels(provider)) return { modelMap: {} };
  const body = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const modelMap: Record<string, string> = {};
  for (const [from, to] of Object.entries(body)) {
    const id = typeof to === "string" ? to.trim() : "";
    if (!id) continue;
    if (!MODEL_ID.test(from) || !MODEL_ID.test(id)) return { error: `${from} → ${id} isn't a pair of model IDs.` };
    if (provider === "kiro" && !KIRO_CLAUDE.test(id)) return { error: `${id} isn't a Claude model: a Kiro account runs Claude's models only.` };
    modelMap[from] = id;
  }
  return { modelMap };
}

/**
 * A Kiro account's pins and afk's moves once a person saves its map or adds
 * it (AFK-7346). Each alias the body lists in `pinned` is pinned by `by` at
 * `at`, each in `followed` follows the seat's newest again, and a pin the
 * body names neither way stands. A pin on an alias the map no longer holds
 * goes, and afk's move is kept only on an alias whose entry is unchanged
 * and unpinned, so the dialog's line on it stays true. Only an alias is
 * pinned: an entry keyed by an ID names its version already. Nothing on any
 * other provider. A sign-in's mark (AFK-8027) stands as it was.
 */
export function kiroFollowSettings(
  provider: AccountProvider,
  was: { providerSettings: ProviderSettings; modelMap: Record<string, string> },
  modelMap: Record<string, string>,
  body: { pinned?: unknown; followed?: unknown },
  by: string | null,
  at: string,
): Pick<ProviderSettings, "pinned" | "moved" | "signIn" | "served"> {
  if (provider !== "kiro") return {};
  const aliases = (raw: unknown) => new Set((Array.isArray(raw) ? raw : []).filter((m): m is string => typeof m === "string" && aliasFamily(m) !== null));
  const pin = aliases(body.pinned);
  const follow = aliases(body.followed);
  const pinned: Record<string, ModelPin> = {};
  for (const [model, p] of Object.entries(was.providerSettings.pinned ?? {})) if (!follow.has(model)) pinned[model] = p;
  for (const model of pin) if (!follow.has(model)) pinned[model] = { by, at };
  for (const model of Object.keys(pinned)) if (!modelMap[model]) delete pinned[model];
  const moved: Record<string, ModelMove> = {};
  for (const [model, m] of Object.entries(was.providerSettings.moved ?? {})) {
    if (!pinned[model] && modelMap[model] && modelMap[model] === was.modelMap[model]) moved[model] = m;
  }
  return {
    ...(Object.keys(pinned).length > 0 ? { pinned } : {}),
    ...(Object.keys(moved).length > 0 ? { moved } : {}),
    // A sign-in's mark (AFK-8027), which no settings field a person sends carries: only a sign-in or a holder change writes it.
    ...(was.providerSettings.signIn ? { signIn: was.providerSettings.signIn } : {}),
    // What the seat served when afk last read it (AFK-8555), which only a reading writes.
    ...(was.providerSettings.served ? { served: was.providerSettings.served } : {}),
  };
}

/**
 * An account's settings as its credential leaves them (AFK-2634): a Roles
 * Anywhere trust anchor and profile only beside the `rolesAnywhere` mark, so
 * `signsThroughRolesAnywhere` reads the same as the secret. A key replacing
 * a Roles Anywhere credential drops them; the role's ARN stays, since a
 * keyless account names one too.
 */
export function rolesAnywhereSettings(settings: ProviderSettings, secret: Record<string, string>): ProviderSettings {
  if (secret.rolesAnywhere === "true") return settings;
  const { trustAnchorArn: _anchor, profileArn: _profile, ...rest } = settings;
  return rest;
}

/**
 * What a keyless credential (AFK-1073), or one on IAM Roles Anywhere
 * (AFK-2634), can't do without: the trust its cloud names. Null where the
 * credential is neither, or the trust is set.
 */
export function keylessTrustError(provider: AccountProvider, secret: Record<string, string>, settings: ProviderSettings): string | null {
  if (provider === "bedrock" && secret.rolesAnywhere === "true") {
    if (!settings.trustAnchorArn) return "An IAM Roles Anywhere account needs its trust anchor's ARN.";
    if (!settings.profileArn) return "An IAM Roles Anywhere account needs its profile's ARN.";
    if (!settings.roleArn) return "An IAM Roles Anywhere account needs the IAM role's ARN.";
    return null;
  }
  if (secret.keyless !== "true") return null;
  if (provider === "vertex" && !settings.workloadProvider) return "A keyless account needs its Workload Identity provider.";
  if (provider === "bedrock" && !settings.roleArn) return "A keyless account needs the IAM role it assumes.";
  return null;
}
