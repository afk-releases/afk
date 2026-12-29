/* ---------- clients ---------- */

import type { DocMeta } from "./documents";
import type { Actor } from "./jobs";
import type { ProductWithContext } from "./products";

/**
 * A client: the entity a product is owned by and worked on behalf of. The
 * seeded "Personal" client is the default home for OSS and personal work.
 */
export interface Client {
  id: string;
  name: string;
  /**
   * What `/c/<slug>/…` names it by (AFK-829): from the name, unique, and
   * frozen at creation, as a product's is.
   */
  slug: string;
  /**
   * The prefix this client's todos are minted under — AFK-1, GLOB-7 — or null
   * for the default, TODO (TODO-121). A product may override it. Rotating it
   * is just setting a new one: refs already minted keep the old prefix,
   * because a ref is fixed the moment it is minted.
   */
  todoPrefix: string | null;
  createdAt: string;
  /**
   * The Claude account this client's sessions and classifier calls run on
   * (AFK-428), or null for the default account.
   */
  accountId: string | null;
  /**
   * The cell that serves this client (AFK-811): where its sessions, checks,
   * builds and environments run once afk is a hub. Null for none, as on a Mac.
   */
  cellId: string | null;
  /**
   * The client's opt-out of cross-product reach (AFK-993): while true, each
   * of its products' sessions reach only their own product's work, unless a
   * grant opens a sibling to them. Filing onto a sibling's list stays open.
   */
  productsApart: boolean;
}

/**
 * How much of another client's work a grant opens (AFK-993): one document, a
 * named route to data that a product's own declared tool serves, or a whole
 * product. Only a whole product may also write, and only where the grant says.
 */
export type GrantWidth = "document" | "route" | "product";

/**
 * A grant (AFK-993): one product's sessions (the reader) may reach a piece of
 * another client's work, given by that client and recorded with who and when.
 * One way only. Revoked grants are kept, stamped, and reach nothing.
 */
export interface ReachGrant {
  id: string;
  readerProductId: string;
  readerProductName: string;
  readerClientId: string;
  readerClientName: string;
  ownerClientId: string;
  ownerClientName: string;
  width: GrantWidth;
  /** The owner's product: what a product or route grant opens. */
  productId: string | null;
  productName: string | null;
  /** The one document a document grant opens. */
  documentId: string | null;
  documentTitle: string | null;
  /** A route grant's name, as the product's declared tool calls it. */
  route: string | null;
  /** A product grant that also edits its todos and documents. */
  edit: boolean;
  givenBy: string;
  givenAt: string;
  revokedBy: string | null;
  revokedAt: string | null;
}

/** What one of afk's own sessions did with a client's work (AFK-993). */
export type AfkReadKind = "read" | "edit" | "history" | "clone";

/** One line of a client's log of afk's reads, under the shared hub's terms. */
export interface AfkRead {
  id: number;
  at: string;
  sessionId: string;
  /** The session's ref, or its title where it has none. */
  sessionLabel: string;
  kind: AfkReadKind;
  /** What it was, in a line: "Read todo ACME-193". */
  what: string;
  /** A history query's SQL. */
  detail: string | null;
}

/**
 * One afk session's reads of a client's work on one day (AFK-993), as the
 * client's Settings lists them: counted in the row, every one beneath it.
 */
export interface AfkReadGroup {
  sessionId: string;
  sessionLabel: string;
  /** The day, YYYY-MM-DD, in the board's local time. */
  day: string;
  reads: number;
  edits: number;
  queries: number;
  clones: number;
  /** Newest first. */
  items: AfkRead[];
}

/** What a client's Settings shows of its reach (AFK-993): `/api/clients/<id>/reach`. */
export interface ClientReach {
  productsApart: boolean;
  /** How many products the client has: the switch means nothing under two. */
  productCount: number;
  given: ReachGrant[];
  received: ReachGrant[];
  /** Who may be given a grant: every other client's products, and this client's own while kept apart. */
  readers: { id: string; name: string; clientId: string; clientName: string }[];
  /** This client's products, which a product or route grant opens. */
  products: { id: string; name: string }[];
  /** This client's documents, which a document grant opens. */
  documents: { id: string; title: string; where: string }[];
  /** afk's reads of this client's work, grouped by session and day. */
  reads: AfkReadGroup[];
  /** Older lines to page from, where there are more. */
  readsBefore: string | null;
  /** The shared hub's terms, where they are written. */
  termsDocId: string | null;
}

/**
 * Where an account's sessions reach Claude (AFK-839). A subscription is a
 * `claude setup-token` token; the rest bill per token. Foundry was proved on
 * afk's job models by AFK-841 and is offered. Bedrock is built but not
 * offered until AWS serves afk's 5.x models to an account it can be proved
 * on, and Vertex (Google Cloud's Agent Platform) until its probe runs: the
 * API takes both, so the integration tier can hold one (`API_PROVIDERS`).
 * `scripted` (AFK-1369) reaches no Claude at all: a session on it runs afk's
 * scripted CLI (`runner/scripted-cli.mts`) in place of Claude Code, with no
 * credential. Only a seed makes one, for a fixture board's sessions.
 * `kiro` (AFK-6738) is a Kiro seat's API key: Settings adds and Checks one,
 * and its sessions will run kiro-cli over ACP (epic AFK-6736), never Claude
 * Code. Until AFK-6741 builds that engine, no session runs on one.
 */
export const ACCOUNT_PROVIDERS = ["subscription", "anthropic", "bedrock", "vertex", "foundry", "scripted", "kiro"] as const;
export type AccountProvider = (typeof ACCOUNT_PROVIDERS)[number];

/**
 * What a provider is (AFK-2047): one row per provider, which every
 * predicate below and every list a screen offers reads. A new provider is
 * one row, and the `Record` makes tsc ask for every field. What a provider
 * does rather than is — minting its credential, Check's call, the
 * gateway's header, the dialog's fields — stays in code that switches on
 * it.
 */
export interface ProviderProfile {
  /** What Settings, the client picker and a push call it. */
  label: string;
  /** Who refuses its credential, as a push, a row's warning and the transcript say it. */
  refuser: string;
  /** What its credential is called on screen and in errors. */
  noun: string;
  /** What Add account says under the provider picker. */
  hint: string;
  /** Settings' Add account offers it: its probe has passed on afk's job models. */
  offered: boolean;
  /** The accounts API takes it (`API_PROVIDERS`). */
  api: boolean;
  /** It bills per token, rather than a subscription's usage windows, so it has budgets and paid months. */
  paid: boolean;
  /** Its sessions call a model. A scripted account runs afk's scripted CLI and calls none (AFK-1369). */
  callsModel: boolean;
  /** Its model IDs are its own: a job's first-party ID reaches it only through the account's model map. */
  mapsModels: boolean;
  /** An account on it can sign in keyless, on a token afk issues (AFK-1073). */
  keyless: boolean;
  /** An account on it names a holder, the one person it serves (AFK-1053). */
  holder: boolean;
  /**
   * What its sessions run (AFK-6738): Claude Code through the Agent SDK, or
   * kiro-cli over ACP. Research and afk's own one-shot model calls run only
   * on `claude` (the plan's decision 16).
   */
  engine: "claude" | "kiro";
}

export const PROVIDERS: Record<AccountProvider, ProviderProfile> = {
  subscription: {
    label: "Claude subscription",
    refuser: "Claude",
    noun: "token",
    // Anthropic's terms keep a subscription to the person it belongs to, which
    // AFK-1053 enforces; the dialog says so where the choice is made (AFK-1047).
    hint: "Runs on a Claude plan's usage windows. Your own subscription, for your own sessions only. A team's or a client's work needs an API key, a cloud provider or a Team or Enterprise plan.",
    offered: true,
    api: true,
    paid: false,
    callsModel: true,
    mapsModels: false,
    keyless: false,
    holder: true,
    engine: "claude",
  },
  anthropic: {
    label: "Anthropic API key",
    refuser: "Anthropic",
    noun: "key",
    hint: "Billed per token to your Anthropic Console workspace.",
    offered: true,
    api: true,
    paid: true,
    callsModel: true,
    mapsModels: false,
    keyless: false,
    holder: false,
    engine: "claude",
  },
  bedrock: {
    label: "Amazon Bedrock",
    refuser: "Bedrock",
    noun: "key",
    // Offered everywhere (AFK-1067): a cell's sessions run in bypass on any
    // model served, and off a hub Check names a model without auto mode.
    hint: "Billed per token to your AWS account. Bedrock has no web search. On a hub any model your account serves will do. On a Mac, sessions need auto mode, which Bedrock gives only on Sonnet 5 and later, Opus 4.7 and later, Haiku 5.5 and Fable, and Check names a model without it.",
    offered: true,
    api: true,
    paid: true,
    callsModel: true,
    mapsModels: true,
    keyless: true,
    holder: false,
    engine: "claude",
  },
  vertex: {
    label: "Google Cloud Agent Platform",
    refuser: "Google Cloud",
    noun: "key",
    hint: "Billed per token to your Google Cloud project. Keyless: sessions sign in on short-lived tokens afk issues, which your project trusts through Workload Identity Federation, so it works where an organisation enforces iam.disableServiceAccountKeyCreation.",
    offered: false,
    api: true,
    paid: true,
    callsModel: true,
    mapsModels: true,
    keyless: true,
    holder: false,
    engine: "claude",
  },
  foundry: {
    label: "Microsoft Foundry",
    refuser: "Foundry",
    noun: "key",
    hint: "Billed per token to your Azure subscription. Each of afk's models runs as a deployment on your Foundry resource.",
    offered: true,
    api: true,
    paid: true,
    callsModel: true,
    mapsModels: true,
    keyless: false,
    holder: false,
    engine: "claude",
  },
  scripted: {
    label: "Scripted CLI (no model)",
    refuser: "afk's scripted CLI",
    noun: "script",
    hint: "Runs afk's scripted CLI in place of Claude: no model, no key, no cost. Only a fixture board's seed makes one.",
    offered: false,
    api: false,
    paid: false,
    callsModel: false,
    mapsModels: false,
    keyless: false,
    holder: false,
    engine: "claude",
  },
  kiro: {
    label: "Kiro",
    refuser: "Kiro",
    noun: "key",
    hint: "A Kiro seat's API key. Sessions run on kiro-cli.",
    offered: true,
    api: true,
    paid: false,
    callsModel: true,
    mapsModels: true,
    keyless: false,
    // The seat is a person's, as a subscription is (the plan's decision 2).
    holder: true,
    engine: "kiro",
  },
};

/** What Settings' Add account offers: only providers whose probe has passed. */
export const OFFERED_PROVIDERS: readonly AccountProvider[] = ACCOUNT_PROVIDERS.filter((p) => PROVIDERS[p].offered);

export function isAccountProvider(v: unknown): v is AccountProvider {
  return typeof v === "string" && (ACCOUNT_PROVIDERS as readonly string[]).includes(v);
}

/** What Settings, the client picker and a push call each provider. */
export const PROVIDER_LABEL: Record<AccountProvider, string> = Object.fromEntries(
  ACCOUNT_PROVIDERS.map((p) => [p, PROVIDERS[p].label]),
) as Record<AccountProvider, string>;

/** What a provider's credential is called on screen and in errors: a subscription's token, everyone else's key. */
export function credentialNoun(provider: AccountProvider): string {
  return PROVIDERS[provider].noun;
}

/** Who refuses a credential, as a push, a row's warning and the transcript say it. */
export function refuserOf(provider: AccountProvider): string {
  return PROVIDERS[provider].refuser;
}

/**
 * What Check says of each part of a Roles Anywhere account's trust that
 * refused (AFK-2634). The account's dialog draws the subjects above its
 * Models table and Check's error under it, so the role's words point up
 * (AFK-6298).
 */
export const ROLES_ANYWHERE_REFUSED_BY: Record<"anchor" | "profile" | "role", string> = {
  anchor: "The trust anchor refused afk's certificate. Check that it names this installation's CA certificate and is enabled",
  profile: "The profile refused. Check that it is enabled and names this role",
  role: "The role refused. Check that the role's trust policy allows rolesanywhere.amazonaws.com for this trust anchor and the subjects shown above the Models table",
};

/** A provider that bills per token, rather than a subscription's usage windows. A scripted account bills nothing. */
export function isPaidProvider(p: AccountProvider): boolean {
  return PROVIDERS[p].paid;
}

/** An account whose sessions run afk's scripted CLI, holding no credential (AFK-1369). */
export function isScriptedProvider(p: AccountProvider): boolean {
  return !PROVIDERS[p].callsModel;
}

/** An account that names a holder, the one person it serves (AFK-1053): a subscription. */
export function providerHasHolder(p: AccountProvider): boolean {
  return PROVIDERS[p].holder;
}

/**
 * Providers whose model IDs are their own: a job's first-party ID reaches
 * them only through the account's model map. A subscription and an API key
 * serve first-party IDs as they are.
 */
export function providerMapsModels(p: AccountProvider): boolean {
  return PROVIDERS[p].mapsModels;
}

/**
 * Whether a Bedrock account signs through IAM Roles Anywhere (AFK-2634), read
 * from its settings: its trust anchor is set exactly while its secret carries
 * the `rolesAnywhere` mark, since the accounts routes write the two together
 * and drop the trust when another credential replaces it
 * (`rolesAnywhereSettings` in `account-fields.ts`). This is what reads it
 * without the secret: the pick, which reads no secret for every member of
 * every pool, and the browser, which is never sent one. What signs reads the
 * mark itself (`isRolesAnywhereSecret`).
 */
export function signsThroughRolesAnywhere(account: Pick<Account, "provider" | "providerSettings">): boolean {
  return account.provider === "bedrock" && !!account.providerSettings.trustAnchorArn;
}

/** Whether an account on it runs Claude Code, which research and afk's own model calls need (AFK-6738). */
export function runsClaudeCode(p: AccountProvider): boolean {
  return PROVIDERS[p].engine === "claude";
}

/** The engine a provider's sessions run on. */
export function engineOf(p: AccountProvider): "claude" | "kiro" {
  return PROVIDERS[p].engine;
}

/** Providers an account can sign in to keyless, on a token afk issues (AFK-1073). */
export function providerTakesKeyless(p: AccountProvider): boolean {
  return PROVIDERS[p].keyless;
}

/**
 * The provider's non-secret settings: Bedrock's and Agent Platform's region,
 * Agent Platform's project, Foundry's resource; and for a keyless account
 * (AFK-1073), what its cloud's trust names: Agent Platform's Workload
 * Identity provider (`projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<id>`)
 * and the service account it impersonates, if any, or the IAM role a
 * Bedrock account assumes.
 */
export interface ProviderSettings {
  region?: string;
  project?: string;
  resource?: string;
  workloadProvider?: string;
  serviceAccount?: string;
  roleArn?: string;
  /**
   * A Bedrock account on IAM Roles Anywhere (AFK-2634): the trust anchor
   * naming the installation's CA and the profile, beside `roleArn`.
   */
  trustAnchorArn?: string;
  profileArn?: string;
  /** Where a Bedrock account's calls may go (AFK-2152); unset reads as `geography`. */
  residency?: BedrockResidency;
  /** A Kiro account's dollars per credit (AFK-6738), which a session's credits are booked at; unset reads as `KIRO_CREDIT_PRICE`. */
  creditPrice?: number;
  /**
   * A Kiro account's aliases a person pinned to the ID its map holds (AFK-7346), each with who pinned it, where
   * one was recorded, and when. An alias not here follows the newest of its family the seat serves.
   */
  pinned?: Record<string, ModelPin>;
  /** A Kiro account's aliases afk last moved up to the seat's newest of their family (AFK-7346): the ID each moved from, and when. */
  moved?: Record<string, ModelMove>;
  /**
   * The Claude model IDs a Kiro account's seat served when Check or the credits reading last read it, and when
   * (AFK-8555): what an alias its map holds no entry for runs on, the newest of its family, before this process
   * has read the seat itself.
   */
  served?: KiroServed;
  /**
   * A Kiro account that runs on its holder's sign-in rather than an API key (AFK-8027): where it signs in, and whose
   * sign-in its secret holds. Never a secret: the screens read it, and it stays when a holder change drops the secret.
   */
  signIn?: KiroSignInMark;
}

/** What a sign-in account says of its sign-in (AFK-8027), outside its secret. */
export interface KiroSignInMark {
  /** The Identity Center start URL, `https://<name>.awsapps.com/start`. */
  startUrl: string;
  /** The Identity Center Region, fixed at sign-in, whose OIDC host alone afk calls for it. */
  idcRegion: string;
  /** The Kiro profile the holder picked, by name. */
  profileName: string;
  /** The person whose sign-in the secret holds, and when they signed in; null once a holder change dropped it. */
  by: string | null;
  at: string | null;
  /** The sign-in's entry on the Expiry register, by id, where one was filed. */
  expiry?: number | null;
  /**
   * When a renewal found that Identity Center had ended the sign-in (AFK-8032: `invalid_grant`, "Resource not
   * found"), so the account holds until its holder signs in again, whose new mark has none.
   */
  endedAt?: string | null;
  /**
   * A renewal's defect, once the hour's access token had lapsed (AFK-8032): when, and what Identity Center
   * answered, by its code alone. The next renewal that works lifts it.
   */
  fault?: { at: string; why: string } | null;
}

/** Whether an account runs on a sign-in (AFK-8027), whether or not one is held now. */
export function holdsSignIn(account: { provider: AccountProvider; providerSettings: Pick<ProviderSettings, "signIn"> }): boolean {
  return account.provider === "kiro" && !!account.providerSettings.signIn;
}

/** Whether a sign-in account waits for its holder to sign in: nobody's sign-in held, or another person's. */
export function signInWaiting(account: Pick<Account, "provider" | "providerSettings" | "holder">): boolean {
  return holdsSignIn(account) && (!account.holder || account.providerSettings.signIn?.by !== account.holder.id);
}

/** The anchor of an account's row on Settings › Model accounts (AFK-8032), which its credential item opens. */
export function accountAnchor(accountId: string): string {
  return `model-account-${accountId}`;
}

/** What an account's credential is called (AFK-8027): its provider's noun, or *sign-in* on an account that runs on one. */
export function accountCredentialNoun(account: { provider: AccountProvider; providerSettings: Pick<ProviderSettings, "signIn"> }): string {
  return holdsSignIn(account) ? "sign-in" : credentialNoun(account.provider);
}

/** Who pinned an alias to its ID, and when (AFK-7346). */
export interface ModelPin {
  by: string | null;
  at: string;
}

/** What a Kiro seat served when afk last read it (AFK-8555). */
export interface KiroServed {
  ids: string[];
  at: string;
}

/** What afk moved an alias from, and when (AFK-7346). */
export interface ModelMove {
  from: string;
  at: string;
}

/** What a Kiro credit costs where an account sets no price: Kiro's rate for pooled and extra credits (the plan's decision 24). */
export const KIRO_CREDIT_PRICE = 0.04;

/** A Kiro account's dollars per credit: its own price, or `KIRO_CREDIT_PRICE` where it sets none (AFK-6742). */
export function creditPriceOf(account: { providerSettings: Pick<ProviderSettings, "creditPrice"> }): number {
  const p = account.providerSettings.creditPrice;
  return typeof p === "number" && Number.isFinite(p) && p > 0 ? p : KIRO_CREDIT_PRICE;
}

/**
 * A Bedrock account's residency (AFK-2152): its calls stay in the Region
 * called (`in_region`), within that Region's geography (`geography`, the
 * default: `eu.`, `us.` and the other geographic profiles), or go anywhere
 * (`global`, only when someone chooses it). `bedrock-residency.ts` holds it.
 */
export type BedrockResidency = "in_region" | "geography" | "global";

export const BEDROCK_RESIDENCIES: readonly BedrockResidency[] = ["in_region", "geography", "global"];

export const RESIDENCY_LABEL: Record<BedrockResidency, string> = {
  in_region: "In-Region",
  geography: "Geography",
  global: "Global",
};

/**
 * A payer for Claude (AFK-428, AFK-839): its provider, its credential, the
 * provider's settings and a model map. The credential lives at `tokenPath`
 * (the column kept its name): on the real board an OpenBao entry,
 * `openbao:afk/accounts/<slug>`, holding the provider's secret fields, and
 * elsewhere a mode-600 file. It never leaves there: not into the store, not
 * to a browser.
 */
export interface Account {
  id: string;
  name: string;
  provider: AccountProvider;
  tokenPath: string;
  providerSettings: ProviderSettings;
  /**
   * First-party model ID (what afk's job settings hold) to the provider's
   * own ID. Empty for a subscription and an API key, which serve
   * first-party IDs as they are.
   */
  modelMap: Record<string, string>;
  /**
   * In All clients' pool (AFK-2754): it serves every level without a pool
   * of its own, and anything that belongs to no client.
   */
  isDefault: boolean;
  /**
   * When a session on this account last ended a turn with
   * `authentication_failed` or `cloud_credential_error`. Null once its
   * credential is replaced or a later turn succeeds.
   */
  tokenRefusedAt: string | null;
  /**
   * The one person a subscription serves (AFK-1053): only work they own, or
   * unowned work at a scope where they're the only person with a role, runs
   * on it. Null on a paid account, which serves anyone, and on a
   * subscription nobody holds yet, which serves nobody.
   */
  holder: Actor | null;
  /**
   * A paid account's budgets in dollars (AFK-840), over London's calendar
   * day, week and month; null for none. The user sets them in Settings and
   * no role writes them. Whichever is reached first holds the account's
   * clients until its period resets. Always all null on a subscription.
   */
  budgets: AccountBudgets;
  /**
   * When the account's provider last refused on money (AFK-840): a billing
   * error, a spend limit, or a 429 naming a quota. It holds the account as a
   * spent budget does, until a Check passes or a turn on it succeeds.
   */
  providerStop: { at: string; reason: string } | null;
  /**
   * A subscription out of usage until its window resets (AFK-1230): when it
   * reached the limit, and the reset. The Inbox lists it once while `until`
   * is ahead, and the ready sweep holds its clients' work until then.
   * `reason`, where there is one, is why it holds in place of its window
   * (AFK-7095): a Kiro seat whose organization locks steering or skills.
   */
  usageLimit: { at: string; until: string; reason?: string } | null;
  /**
   * When a start on this account failed because its own credential is
   * missing, unreadable or empty (AFK-1983), with the error that said so.
   * The ready sweep holds its clients' work while it stands, and the Inbox
   * lists it once. Null once a credential is saved, it reads again, a Check
   * signs in or a turn on it runs.
   */
  credentialUnreadable: { at: string; why: string } | null;
  /**
   * Whether sessions on this account reach afk's tools as a shell command,
   * `afk-tool`, rather than as the harness MCP server (AFK-7507). Off by
   * default, and set only by an Admin at All clients. It moves every session
   * that starts on the account, whatever its job, from its next start.
   */
  toolsByCommand: boolean;
  /**
   * A subscription's Claude resets in hand (AFK-10638), as an Admin records
   * them on Settings › Model accounts. Absent reads as none: only a
   * subscription holds any.
   */
  resets?: AccountResets;
  /**
   * When a person removed the account (AFK-8556), absent or null on one in
   * use. A removed account keeps its row for the records that name it, Spend
   * among them, and leaves every list that offers an account for new work.
   */
  removedAt?: string | null;
  createdAt: string;
}

/**
 * The full resets Anthropic has granted a subscription and its holder hasn't
 * used (AFK-10638): how many, the last London day they can be used
 * (`YYYY-MM-DD`, null while none is held), when that record was saved, and
 * when afk last read one used (`reset-seen.ts`). One count and one date per
 * subscription: a later grant is recorded with the soonest date.
 */
export interface AccountResets {
  held: number;
  until: string | null;
  recordedAt: string | null;
  usedAt: string | null;
}

/** A paid account's three budgets in dollars, each null for none (AFK-840). */
export interface AccountBudgets {
  daily: number | null;
  weekly: number | null;
  monthly: number | null;
}

/** No budgets: a subscription's, and a paid account's until the user sets one. */
export const NO_BUDGETS: AccountBudgets = Object.freeze({ daily: null, weekly: null, monthly: null });

/** An account as Settings lists it: with the clients that name it. */
/** A level a Claude account pool belongs to (AFK-2754): All clients, a client or a product. */
export type PoolLevel = { kind: "all" } | { kind: "client"; id: string } | { kind: "product"; id: string };

export interface AccountWithClients extends Account {
  /** Clients whose own pool holds this account (AFK-2754). */
  clients: { id: string; name: string; slug: string }[];
  /** Products whose own pool holds this account (AFK-2757). */
  products: { id: string; name: string; slug: string }[];
  /** On an account in All clients' pool, the clients with no pool of their own, which use it; empty on any other (AFK-980). */
  inheriting: { id: string; name: string; slug: string }[];
  /**
   * What keeps the account from being removed (AFK-8556): the levels whose
   * pool holds it by name, the open todos pinned to it by ref, the clients a
   * share grants it to, and how many sessions not yet ended were spawned on
   * it. Empty where nothing does, and absent on any list but Settings'.
   */
  uses?: AccountUses;
  /** Where a cell's gateway can't trade its Roles Anywhere certificate, with no live hour left (AFK-15210): the earliest such cell's. Absent on any list but Settings', and from a hub before it. */
  gatewayTrade?: TradeFault | null;
}

/**
 * A Roles Anywhere trade failing in a cell (AFK-15210), as the cell's agent
 * reported it: the cell by name, when the trade first failed, and the
 * agent's words.
 */
export interface TradeFault {
  cell: string;
  since: string;
  why: string;
}

/** What keeps an account in use (AFK-8556), each part absent where empty. */
export interface AccountUses {
  pools?: string[];
  todos?: string[];
  shares?: string[];
  sessions?: number;
}

/** Which prefix a product's next todo gets, and who chose it. */
export interface TodoPrefix {
  prefix: string;
  /** `default` means nobody chose — the prefix is TODO. */
  source: "product" | "client" | "default";
  /** The number the next todo will carry, so the UI can say "next: AFK-1". */
  next: number;
}

export interface ClientWithProducts extends Client {
  /** The whole portfolio, live first then archived — the client's page shows both. */
  products: ProductWithContext[];
  /** The client's own documents — independent of its products' docs. */
  docs: DocMeta[];
}
