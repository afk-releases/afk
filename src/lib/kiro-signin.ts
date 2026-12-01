import { randomUUID } from "node:crypto";
import { type Account, holdsSignIn, signInWaiting, type KiroSignInMark } from "./domain/clients";
import type { Actor } from "./domain/jobs";
import { type AccountSecret, readAccountSecret } from "./account-token";
import { idcStubFetch } from "./idc-stub";
import { KiroRefused, listKiroProfiles, profileRegionOf, type KiroCredential, type KiroProfile } from "./kiro-management";
import { kiroStubbed } from "./kiro-stub";
import { nudge } from "./live";
import { log } from "./log";
import type { SignInEnding, SignInView } from "./kiro-signin-words";
import { outsideRequest } from "./request-note";
import { outsideCount } from "./store/connection";

/**
 * A Kiro account on the sign-in of the person who holds it (AFK-8027, part 1
 * of plan 0b0fe3c7), so afk runs on a Kiro organisation that has API keys
 * turned off. Every term here is the Security lead's (AFK-8004, trust AFK-8008,
 * *The fence › Who is let in*):
 *
 * - **The device flow runs from the hub** against IAM Identity Center's OIDC
 *   service, `oidc.<region>.amazonaws.com`, in the Region the sign-in names
 *   in AWS's form, fixed at its start and never taken from a request after
 *   (term 4.8). Only `client/register`, `device_authorization` and `token`
 *   are called (term 4.2). The registration asks Kiro's own scopes alone,
 *   never `sso:account:access` (AFK-8013's bound). An error is logged by its
 *   code, never its body.
 * - **The person sees only the user code and a link** whose host is
 *   Identity Center's, `*.awsapps.com`, `device.sso.<region>.amazonaws.com`,
 *   the Region's instance portal (AFK-9068) or AWS's sign-in host for the
 *   Region (AFK-9510); any other link is refused, none shown, and a shown
 *   link and a refused one are each logged by host alone (term 4.6). The device code,
 *   the client secret and every token stay in this module's memory while
 *   the flow runs, and the dialog reads the flow back by its id alone.
 * - **The person who signs in is the holder** (the plan's decision 6), and
 *   the finish checks again that they still are (term 4.6).
 * - **The secret** is the account's as a key is (`account-token.ts`), held in
 *   OpenBao on the hub, flat beside a mark: `{ signIn: "true", clientId,
 *   clientSecret, refreshToken, idcRegion, startUrl, profileArn,
 *   clientSecretExpiresAt }`. It never reaches a cell or a pod (term 4.1).
 * - **The hour's access token lives in hub memory alone**, and goes out only
 *   to the account's slot in the gateways of cells that serve its clients
 *   (term 4.10). The renewal (`renewKiroSignIns`, on the egress sweep's ten
 *   minutes, in the shape of `refreshEnvironmentTokens`) trades the refresh
 *   token for a new one before the hour ends and rewrites those slots.
 *
 * Where Kiro is the stand-in (`kiroStubbed`), Identity Center is too
 * (`idc-stub.ts`).
 */

/** The scopes a sign-in's client asks: Kiro's own, as kiro-cli's do, and never `sso:account:access` (AFK-8013's bound). */
export const KIRO_SIGN_IN_SCOPES = ["codewhisperer:completions", "codewhisperer:analysis", "codewhisperer:conversations"] as const;

/** The only OIDC calls afk makes (term 4.2). */
const OIDC_PATHS = ["client/register", "device_authorization", "token"] as const;
type OidcPath = (typeof OIDC_PATHS)[number];

/** An AWS Region's name, as the OIDC host is built from: `eu-west-2`, `us-gov-west-1`. */
const AWS_REGION = /^[a-z]{2}(-gov)?-[a-z]+-\d$/;

/** A start URL afk takes: Identity Center's own, `https://<name>.awsapps.com/start`. */
const START_URL = /^https:\/\/[a-z0-9][a-z0-9-]{0,62}\.awsapps\.com\/start\/?(#\/?)?$/;

/** How long one OIDC call may take. */
const CALL_MS = 10_000;
/** A flow is forgotten this long after it started, however it ended. */
const FLOW_TTL_MS = 30 * 60_000;
/** A held access token is renewed once it has less than this left: the renewal's ten minutes, twice over. */
export const RENEW_AHEAD_MS = 20 * 60_000;

/** Whether `region` is an AWS Region's name, as the OIDC host must be built from (term 4.8). */
export function isAwsRegion(region: string): boolean {
  return AWS_REGION.test(region);
}

/** Whether `url` is an Identity Center start URL. */
export function isStartUrl(url: string): boolean {
  return START_URL.test(url);
}

/** The OIDC endpoint for one of afk's three calls, in a Region of AWS's form; throws on any other Region. */
export function oidcUrl(region: string, call: OidcPath): string {
  if (!isAwsRegion(region)) throw new Error(`"${region}" isn't an AWS Region's name`);
  if (!OIDC_PATHS.includes(call)) throw new Error(`afk calls only ${OIDC_PATHS.join(", ")} at Identity Center`);
  return `https://oidc.${region}.amazonaws.com/${call}`;
}

/**
 * Whether a verification link Identity Center answered is one afk may show
 * (term 4.6): https, no credentials or port, on `*.awsapps.com`, the
 * sign-in Region's `device.sso.<region>.amazonaws.com`, or that Region's
 * instance portal, `ssoins-<id>.<region>.portal.amazonaws.com` on the IPv4
 * endpoint and `ssoins-<id>.portal.<region>.app.aws` on dual-stack, where
 * `<id>` is one label of lower-case letters and digits (AFK-9068, trust
 * AFK-9067), or AWS's own sign-in host for that Region, exactly
 * `<region>.signin.aws` or `<region>.signin.aws.amazon.com`, where device
 * links now come as `/platform/authorize?request_uri=…` (AFK-9510, trust
 * AFK-9509). Every host is matched whole, never by suffix.
 */
export function trustedVerificationLink(link: string, idcRegion: string): boolean {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return false;
  const host = url.hostname;
  if (/^[a-z0-9][a-z0-9-]{0,62}\.awsapps\.com$/.test(host) || host === `device.sso.${idcRegion}.amazonaws.com`) return true;
  if (!isAwsRegion(idcRegion)) return false;
  if (host === `${idcRegion}.signin.aws` || host === `${idcRegion}.signin.aws.amazon.com`) return true;
  const portal = /^ssoins-([a-z0-9]+)\.(.+)$/.exec(host);
  return !!portal && (portal[2] === `${idcRegion}.portal.amazonaws.com` || portal[2] === `portal.${idcRegion}.app.aws`);
}

/** The host of a link Identity Center answered, for the log line a shown or refused link writes: never the link, which carries the user code or a `request_uri`. */
export function linkHost(link: string): string | null {
  try {
    return new URL(link).hostname || null;
  } catch {
    return null;
  }
}

/** The line dispatch gives where a cell's gateway can't put a sign-in in yet, until part 2 (AFK-8028) makes it report it. */
export function signInCellLine(name: string): string {
  return `${name} runs on a sign-in, and this cell's gateway can't put one in yet: upgrade the cell before its sessions run on it`;
}

/** Whether a secret holds a sign-in rather than a key. */
export function isSignInSecret(s: AccountSecret): boolean {
  return s.signIn === "true";
}

/** The secret's fields a holder change, or deleting the account, must delete at once (term 4.7). */
export const SIGN_IN_SECRETS = ["clientId", "clientSecret", "refreshToken", "clientSecretExpiresAt"] as const;

/** A sign-in's secret with its client and refresh token gone, as a holder change leaves it (term 4.7). */
export function droppedSignIn(s: AccountSecret): AccountSecret {
  const kept: AccountSecret = {};
  for (const [k, v] of Object.entries(s)) if (!(SIGN_IN_SECRETS as readonly string[]).includes(k)) kept[k] = v;
  return kept;
}

// ---------------------------------------------------------------------------
// Identity Center's OIDC service.

type Fetch = typeof fetch;

/** Identity Center answered with an error: its code, and its `error_description` beside it where it gave one (AFK-11143). */
export class IdcError extends Error {
  constructor(
    readonly code: string,
    readonly description: string = "",
  ) {
    super(`Identity Center answered ${code}${description ? ` (${description.slice(0, 200)})` : ""}`);
  }
}

async function oidc(region: string, call: OidcPath, body: Record<string, unknown>, fetchImpl: Fetch): Promise<Record<string, unknown>> {
  const doFetch = kiroStubbed() ? idcStubFetch : fetchImpl;
  let res: Response;
  try {
    res = await doFetch(oidcUrl(region, call), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(CALL_MS),
    });
  } catch (e) {
    throw new IdcError("unreachable", e instanceof Error ? e.name : "");
  }
  let said: Record<string, unknown> = {};
  try {
    said = (await res.json()) as Record<string, unknown>;
  } catch {
    // Read below as an answer afk can't read.
  }
  if (!res.ok) throw new IdcError(typeof said.error === "string" ? said.error : `http_${res.status}`, typeof said.error_description === "string" ? said.error_description : "");
  return said;
}

const str = (v: unknown) => (typeof v === "string" && v ? v : null);

/** A client registered for one sign-in, with Kiro's scopes alone. */
export interface IdcClient {
  clientId: string;
  clientSecret: string;
  /** When the client's secret lapses, as an ISO instant: 90 days on. */
  expiresAt: string;
}

export async function registerClient(region: string, fetchImpl: Fetch = fetch): Promise<IdcClient> {
  const said = await oidc(region, "client/register", { clientName: "afk", clientType: "public", scopes: [...KIRO_SIGN_IN_SCOPES] }, fetchImpl);
  const clientId = str(said.clientId);
  const clientSecret = str(said.clientSecret);
  const expires = typeof said.clientSecretExpiresAt === "number" ? said.clientSecretExpiresAt : null;
  if (!clientId || !clientSecret || !expires) throw new IdcError("unreadable");
  return { clientId, clientSecret, expiresAt: new Date(expires * 1000).toISOString() };
}

/** A device authorization: the code the person enters, the link, and what stays on the hub. */
export interface DeviceAuthorization {
  deviceCode: string;
  userCode: string;
  link: string;
  expiresAt: number;
  intervalMs: number;
}

export async function startDeviceAuthorization(region: string, client: IdcClient, startUrl: string, now = Date.now(), fetchImpl: Fetch = fetch): Promise<DeviceAuthorization> {
  const said = await oidc(region, "device_authorization", { clientId: client.clientId, clientSecret: client.clientSecret, startUrl }, fetchImpl);
  const deviceCode = str(said.deviceCode);
  const userCode = str(said.userCode);
  const link = str(said.verificationUriComplete) ?? str(said.verificationUri);
  if (!deviceCode || !userCode || !link) throw new IdcError("unreadable");
  const expiresIn = typeof said.expiresIn === "number" ? said.expiresIn : 600;
  const interval = typeof said.interval === "number" && said.interval > 0 ? said.interval : 5;
  return { deviceCode, userCode, link, expiresAt: now + expiresIn * 1000, intervalMs: interval * 1000 };
}

/** What a token call gives: the hour's access token, and on a device code the refresh token too. */
export interface IdcTokens {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
}

async function token(region: string, body: Record<string, unknown>, now: number, fetchImpl: Fetch): Promise<IdcTokens> {
  const said = await oidc(region, "token", body, fetchImpl);
  const accessToken = str(said.accessToken);
  if (!accessToken) throw new IdcError("unreadable");
  const expiresIn = typeof said.expiresIn === "number" ? said.expiresIn : 3600;
  return { accessToken, refreshToken: str(said.refreshToken), expiresAt: now + expiresIn * 1000 };
}

/** One poll of a device code: its tokens once approved; throws `IdcError` with `authorization_pending` before. */
export async function pollDeviceToken(region: string, client: IdcClient, deviceCode: string, now = Date.now(), fetchImpl: Fetch = fetch): Promise<IdcTokens> {
  return token(region, { clientId: client.clientId, clientSecret: client.clientSecret, grantType: "urn:ietf:params:oauth:grant-type:device_code", deviceCode }, now, fetchImpl);
}

/**
 * A refresh answered `invalid_grant`, so its holder must sign in again
 * (AFK-11143): a refresh grant presents only the refresh token, so whatever
 * the description says (AFK-7462's record: "Resource not found"; a bad token:
 * "Invalid refresh token provided"), only a new sign-in mends it. Its message
 * keeps Identity Center's answer.
 */
export class SignInEnded extends Error {
  readonly signInEnded = true;
}

export async function refreshAccessToken(s: AccountSecret, now = Date.now(), fetchImpl: Fetch = fetch): Promise<IdcTokens> {
  if (!isSignInSecret(s) || !s.clientId || !s.clientSecret || !s.refreshToken) throw new Error("no sign-in is held");
  try {
    return await token(s.idcRegion, { clientId: s.clientId, clientSecret: s.clientSecret, grantType: "refresh_token", refreshToken: s.refreshToken }, now, fetchImpl);
  } catch (e) {
    if (e instanceof IdcError && e.code === "invalid_grant") throw new SignInEnded(`Identity Center ended its sign-in, answering ${e.message.replace(/^Identity Center answered /, "")}`);
    throw e;
  }
}

// ---------------------------------------------------------------------------
// The flow Settings runs, held on the hub.

export type { SignInEnding, SignInView };

interface Flow {
  view: SignInView;
  person: Actor;
  /** The account a *Sign in again* runs for; absent on Add. */
  accountId: string | null;
  idcRegion: string;
  startUrl: string;
  startedAt: number;
  client?: IdcClient;
  tokens?: IdcTokens;
}

const FLOWS = Symbol.for("afk.kiro-signin.flows");
type FlowGlobal = typeof globalThis & { [FLOWS]?: Map<string, Flow> };
const flows = (): Map<string, Flow> => ((globalThis as FlowGlobal)[FLOWS] ??= new Map());

function sweepFlows(now: number) {
  for (const [id, f] of flows()) if (now - f.startedAt > FLOW_TTL_MS) flows().delete(id);
}

/** Test seams: the network, the clock, and how long a poll waits. */
export interface FlowDeps {
  fetch?: Fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Start a sign-in for `person`: answers at once with the flow's id, and runs
 * the device flow on in the hub, which the dialog reads back by that id
 * (`signInView`). On *Sign in again* `accountId` names the account. Throws
 * on a start URL or Region that isn't Identity Center's.
 */
export function startSignIn(a: { person: Actor; idcRegion: string; startUrl: string; accountId?: string | null }, deps: FlowDeps = {}): SignInView {
  const now = deps.now ?? Date.now;
  if (!isAwsRegion(a.idcRegion)) throw new Error("Give the Identity Center Region in AWS's form, such as eu-west-2.");
  if (!isStartUrl(a.startUrl)) throw new Error("Give the start URL as Identity Center shows it, https://<name>.awsapps.com/start.");
  sweepFlows(now());
  const id = randomUUID();
  const flow: Flow = { view: { id, state: "starting" }, person: a.person, accountId: a.accountId ?? null, idcRegion: a.idcRegion, startUrl: a.startUrl, startedAt: now() };
  flows().set(id, flow);
  // The flow outlives the request that started it by up to ten minutes, so it runs outside that request's stores (2.44), as a stored Check does.
  void outsideRequest(() => outsideCount(() => runFlow(flow, deps))).catch((e: unknown) => {
    log.warn("kiro-signin", `a sign-in stopped: ${e instanceof IdcError ? e.message : "an error afk can't read"}`);
    end(flow, "failed");
  });
  return flow.view;
}

/** A flow's next state, which a dialog watching it is nudged to read (`useLive`), as a stored Check's is (AFK-4711). */
function show(flow: Flow, view: SignInView) {
  flow.view = view;
  nudge();
}

function end(flow: Flow, ending: SignInEnding) {
  delete flow.client;
  delete flow.tokens;
  show(flow, { id: flow.view.id, state: "ended", ending });
}

async function runFlow(flow: Flow, deps: FlowDeps) {
  const fetchImpl = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref?.()));
  const client = await registerClient(flow.idcRegion, fetchImpl);
  flow.client = client;
  const device = await startDeviceAuthorization(flow.idcRegion, client, flow.startUrl, now(), fetchImpl);
  if (!trustedVerificationLink(device.link, flow.idcRegion)) {
    log.warn("kiro-signin", "a sign-in stopped: Identity Center answered a link on a host afk doesn't trust", { host: linkHost(device.link) });
    return end(flow, "untrusted");
  }
  log.info("kiro-signin", "a sign-in shows Identity Center's link", { host: linkHost(device.link) });
  show(flow, { id: flow.view.id, state: "code", userCode: device.userCode, link: device.link, expiresAt: new Date(device.expiresAt).toISOString() });
  let interval = device.intervalMs;
  for (;;) {
    if (!flows().has(flow.view.id)) return;
    if (now() >= device.expiresAt) return end(flow, "expired");
    await sleep(interval);
    try {
      flow.tokens = await pollDeviceToken(flow.idcRegion, client, device.deviceCode, now(), fetchImpl);
      break;
    } catch (e) {
      if (!(e instanceof IdcError)) throw e;
      if (e.code === "authorization_pending") continue;
      if (e.code === "slow_down") {
        interval += 5000;
        continue;
      }
      if (e.code === "access_denied") return end(flow, "denied");
      if (e.code === "expired_token") return end(flow, "expired");
      throw e;
    }
  }
  if (!flow.tokens.refreshToken) throw new IdcError("unreadable");
  let profiles: KiroProfile[];
  try {
    profiles = await listKiroProfiles(flow.tokens.accessToken, fetchImpl);
  } catch (e) {
    // A profile with device flow turned off refuses the sign-in it binds (AFK-7462's record, Kiro's governance page).
    if (e instanceof KiroRefused && /device/i.test(e.message)) return end(flow, "deviceOff");
    throw e;
  }
  if (profiles.length === 0) return end(flow, "noProfile");
  show(flow, { id: flow.view.id, state: "profiles", profiles });
}

/** A flow as the person who started it reads it; null for anyone else, and once it is forgotten. */
export function signInView(id: string, personId: string): SignInView | null {
  const flow = flows().get(id);
  return flow && flow.person.id === personId ? flow.view : null;
}

/** What a finished sign-in leaves for its account: the secret, its mark, the profile's Region and the hour's token. */
export interface SignedIn {
  secret: AccountSecret;
  mark: KiroSignInMark;
  region: string;
  accessToken: string;
  accessExpiresAt: number;
  /** When the sign-in lapses at the latest: 90 days on, or the client's own expiry where sooner. */
  lapsesAt: string;
  person: Actor;
  accountId: string | null;
}

/** The longest an Identity Center session for Kiro lasts, with extended sessions on (AFK-7462's record). */
const SESSION_MAX_MS = 90 * 86_400_000;

/** Which account a flow signs in to again, or null on Add; undefined where there is no such flow of this person's. */
export function signInAccountOf(id: string, personId: string): string | null | undefined {
  const flow = flows().get(id);
  return flow && flow.person.id === personId ? flow.accountId : undefined;
}

/**
 * Take a flow's sign-in, once its person has picked `profileArn`: the flow
 * is forgotten once taken. `stillHolder` is the finish's check that the
 * person still is the holder (term 4.6); where it fails, the flow ends
 * `notHolder` and nothing is kept. Null where the flow is not this person's,
 * not at its profiles, or names no such profile.
 */
export function takeSignIn(id: string, person: Actor, profileArn: string, stillHolder: boolean, now = Date.now()): SignedIn | { ending: SignInEnding } | null {
  const flow = flows().get(id);
  if (!flow || flow.person.id !== person.id || flow.view.state !== "profiles" || !flow.client || !flow.tokens?.refreshToken) return null;
  const profile = flow.view.profiles.find((p) => p.arn === profileArn);
  const region = profile ? profileRegionOf(profile.arn) : null;
  if (!profile || !region) return null;
  if (!stillHolder) {
    end(flow, "notHolder");
    return { ending: "notHolder" };
  }
  const { client, tokens } = flow;
  flows().delete(id);
  const lapsesAt = new Date(Math.min(now + SESSION_MAX_MS, Date.parse(client.expiresAt))).toISOString();
  return {
    secret: {
      signIn: "true",
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      refreshToken: tokens.refreshToken!,
      idcRegion: flow.idcRegion,
      startUrl: flow.startUrl,
      profileArn: profile.arn,
      clientSecretExpiresAt: client.expiresAt,
    },
    mark: { startUrl: flow.startUrl, idcRegion: flow.idcRegion, profileName: profile.name, by: person.id, at: new Date(now).toISOString() },
    region,
    accessToken: tokens.accessToken,
    accessExpiresAt: tokens.expiresAt,
    lapsesAt,
    person,
    accountId: flow.accountId,
  };
}

/** Forget a flow: its dialog closed, or a test. */
export function dropSignIn(id: string): void {
  flows().delete(id);
}

// ---------------------------------------------------------------------------
// The hour's access token, in hub memory alone.

const ACCESS = Symbol.for("afk.kiro-signin.access");
type AccessGlobal = typeof globalThis & { [ACCESS]?: Map<string, { token: string; expiresAt: number }> };
const access = () => ((globalThis as AccessGlobal)[ACCESS] ??= new Map());

/**
 * Each account's sign-in, counted: a sign-in's finish and its drop each
 * start a new one, so a renewal that began on the one before can tell, after
 * every wait, that what it holds is no longer the account's (term 4.7).
 */
const GENERATION = Symbol.for("afk.kiro-signin.generation");
type GenerationGlobal = typeof globalThis & { [GENERATION]?: Map<string, number> };
const generations = () => ((globalThis as GenerationGlobal)[GENERATION] ??= new Map());
const generationOf = (accountId: string) => generations().get(accountId) ?? 0;
const nextGeneration = (accountId: string) => generations().set(accountId, generationOf(accountId) + 1);

/**
 * Which sign-in of the account is current: read before an access token is held, and again under a gateway slot's
 * claim before it is written (AFK-9370), so a write begun before a drop writes nothing of the sign-in dropped.
 */
export function signInGeneration(accountId: string): number {
  return generationOf(accountId);
}

/** Hold the access token a sign-in's finish gives: the account's sign-in from now on. */
export function holdAccessToken(accountId: string, accessToken: string, expiresAt: number): void {
  nextGeneration(accountId);
  slotTokens().delete(accountId);
  access().set(accountId, { token: accessToken, expiresAt });
}

/** An account's held access token, where it has more than a minute left; null otherwise. */
export function heldAccessToken(accountId: string, now = Date.now()): string | null {
  const held = access().get(accountId);
  return held && held.expiresAt - now > 60_000 ? held.token : null;
}

/** How long an access token Identity Center issues lasts: the hour's token. */
const ACCESS_HOUR_MS = 60 * 60_000;

/**
 * Whether an account's hour's token has lapsed, for the renewal's defect
 * (AFK-8032): the one held has less than a minute left, or, where none is
 * held, the hub started over an hour ago (AFK-9752). A restart empties hub
 * memory while the gateways keep the token written before it, good for up to
 * that hour, so until then the lapse is unknown and holds nothing.
 */
export function accessLapsed(accountId: string, now = Date.now(), started = performance.timeOrigin): boolean {
  if (access().has(accountId)) return !heldAccessToken(accountId, now);
  return now - started >= ACCESS_HOUR_MS;
}

/** Forget an account's access token: its sign-in was dropped. */
export function forgetAccessToken(accountId: string): void {
  access().delete(accountId);
  slotTokens().delete(accountId);
}

/**
 * A sign-in account's access token: the one held, while it has more than
 * {@link RENEW_AHEAD_MS} left, else a new one from its refresh token. Throws
 * `SignInEnded` where Identity Center ended the sign-in, and names the
 * account where it holds no sign-in.
 */
export async function kiroAccessToken(account: Account, now = Date.now(), fetchImpl: Fetch = fetch): Promise<string> {
  if (signInWaiting(account)) throw new Error(`${account.name} waits for ${account.holder?.name ?? "a holder"} to sign in`);
  const generation = generationOf(account.id);
  const held = access().get(account.id);
  if (held && held.expiresAt - now > RENEW_AHEAD_MS) return held.token;
  const tokens = await refreshAccessToken(readAccountSecret(account), now, fetchImpl);
  // Dropped or signed in afresh while Identity Center answered: the token is the sign-in before's, so it is never held.
  if (generationOf(account.id) !== generation) throw new Error(`${account.name}'s sign-in changed while it was renewed`);
  access().set(account.id, { token: tokens.accessToken, expiresAt: tokens.expiresAt });
  return tokens.accessToken;
}

/** What Check, models and credits call Kiro with (AFK-8027): an account's key, or its sign-in's hour and profile. */
export async function kiroCredentialOf(account: Account): Promise<KiroCredential> {
  const secret = readAccountSecret(account);
  if (!isSignInSecret(secret)) return secret.apiKey.trim();
  return { accessToken: await kiroAccessToken(account), profileArn: secret.profileArn };
}

// ---------------------------------------------------------------------------
// The renewal.

const SLOT_TOKENS = Symbol.for("afk.kiro-signin.slot-tokens");
type SlotGlobal = typeof globalThis & { [SLOT_TOKENS]?: Map<string, string>; __afkSignInWarned?: Map<string, string> };
const slotTokens = () => ((globalThis as SlotGlobal)[SLOT_TOKENS] ??= new Map());
const warned = () => ((globalThis as SlotGlobal).__afkSignInWarned ??= new Map());

/**
 * The renewal (AFK-8027, trust AFK-8007), on the egress sweep's ten minutes:
 * each account on a sign-in its holder holds has its access token renewed
 * before the hour ends, and where the token is new, every slot written for
 * it (one per client whose cells run it, `claudeAccountSlot`) is written
 * again with the access token alone. The refresh token and the client
 * secret never leave the hub. A refusal is said once, by its code.
 */
export async function renewKiroSignIns(now = Date.now(), fetchImpl: Fetch = fetch): Promise<void> {
  const { listAccounts } = await import("./store/bound/accounts");
  const { holdingSlots, recordWritten, slotVersion, writtenCredentials } = await import("./gateway/written");
  const { writeForClient, gatewayWritable } = await import("./gateway/writer");
  for (const account of await listAccounts()) {
    // An ended sign-in stays ended (AFK-8032): only its holder's new sign-in, whose mark has no end, renews again.
    if (!holdsSignIn(account) || signInWaiting(account) || account.providerSettings.signIn?.endedAt) continue;
    const generation = generationOf(account.id);
    const current = () => generationOf(account.id) === generation;
    try {
      const token = await kiroAccessToken(account, now, fetchImpl);
      warned().delete(account.id);
      if (account.providerSettings.signIn?.fault) await markSignIn(account, { fault: null });
      if (slotTokens().get(account.id) === token || !gatewayWritable()) continue;
      // The slots as they stand now, and each written only while the sign-in is still the one renewed: a drop between writes stops the rest.
      // Each slot claimed across the check and its write (AFK-9370), so a drop's empty write, which claims it too, lands
      // after a write already past its check, and a write after the drop finds the generation moved.
      // Each with its version beside it, in the one write, and recorded so the orders carry it (AFK-11195).
      const value = `Bearer ${token}`;
      const version = slotVersion(account.id, value);
      for (const [key, w] of Object.entries(await writtenCredentials())) {
        if (w.account !== account.id || w.provider !== "kiro") continue;
        const wrote = await holdingSlots([{ client: w.client, path: w.remoteKey }], async () => {
          if (!current()) return false;
          await writeForClient(w.client, [{ path: w.remoteKey, key, data: { value, version } }]);
          await recordWritten(key, { ...w, version });
          return true;
        });
        if (!wrote) break;
      }
      if (current()) slotTokens().set(account.id, token);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      if (warned().get(account.id) !== why) log.warn("kiro-signin", `${account.name}'s sign-in wasn't renewed: ${why}`);
      warned().set(account.id, why);
      // The holds (AFK-8032): an ended sign-in at once, since only its holder can mend it; a defect only once the hour's
      // token it still has has lapsed, so one 5xx inside the hour holds nothing, nor one inside a boot's first hour
      // (AFK-9752). Only while the sign-in is the one renewed.
      if (!current()) continue;
      if (e instanceof SignInEnded) await markSignIn(account, { endedAt: new Date(now).toISOString(), fault: null });
      else if (e instanceof IdcError && accessLapsed(account.id, now) && account.providerSettings.signIn?.fault?.why !== e.message) {
        await markSignIn(account, { fault: { at: new Date(now).toISOString(), why: e.message } });
      }
    }
  }
}

/**
 * Stamp or lift an ended sign-in or a renewal's defect on an account's mark
 * (AFK-8032), only while the mark is still the sign-in read: its `by` and
 * `at` unchanged, so a holder's new sign-in, or a drop, written meanwhile is
 * never stamped. The write itself nudges the board (`onWrite`).
 */
export async function markSignIn(account: Account, change: Pick<KiroSignInMark, "endedAt" | "fault">): Promise<void> {
  const { reshapeAccount } = await import("./store/bound/accounts");
  const read = account.providerSettings.signIn;
  if (!read) return;
  await reshapeAccount(account.id, (now) => {
    const mark = now.providerSettings.signIn;
    if (!mark || mark.by !== read.by || mark.at !== read.at) return null;
    const next = { ...mark, ...change };
    if ((next.endedAt ?? null) === (mark.endedAt ?? null) && JSON.stringify(next.fault ?? null) === JSON.stringify(mark.fault ?? null)) return null;
    return { providerSettings: { ...now.providerSettings, signIn: next }, modelMap: now.modelMap };
  });
}

/** Lift a renewal's defect (AFK-8032): a Check on the account signed in, so Identity Center renews it again. */
export async function liftSignInFault(accountId: string): Promise<void> {
  const { getAccount } = await import("./store/bound/accounts");
  const account = await getAccount(accountId);
  if (account?.providerSettings.signIn?.fault) await markSignIn(account, { fault: null });
}

/**
 * Delete an account's sign-in at once (the Security lead's term 4.7): its
 * client secret and refresh token out of the secret, the hour's token out
 * of hub memory, out of every gateway's orders and its slots written empty, and its entry off the
 * Expiry register. The mark stays, naming nobody, so the account still runs
 * on a sign-in and waits for its holder to sign in afresh. Called before a
 * holder change is written; deleting an account would call it too, but afk
 * has no way to delete one yet.
 */
export async function dropAccountSignIn(account: Account): Promise<void> {
  // Before any wait, so a renewal in flight holds and writes nothing of the sign-in being dropped.
  nextGeneration(account.id);
  forgetAccessToken(account.id);
  const { replaceSecretAt } = await import("./account-token");
  const { reshapeAccount } = await import("./store/bound/accounts");
  const { clearWritten, forgetIfSame, holdingSlots, writtenCredentials } = await import("./gateway/written");
  let secret: AccountSecret | null = null;
  try {
    secret = readAccountSecret(account);
  } catch {
    // Nothing readable is held, so nothing is left to delete from it.
  }
  if (secret && isSignInSecret(secret)) await replaceSecretAt(account.tokenPath, "kiro", droppedSignIn(secret));
  // Its slots written empty (AFK-9290). A recorded slot stays in the orders as it is, so a refusal forgets the rest anyway,
  // their token lapsing within its hour, and the drop carries on.
  const slots = Object.entries(await writtenCredentials()).filter(([, w]) => w.account === account.id && w.provider === "kiro");
  await clearWritten(slots, `${account.name}'s Kiro slots`).catch(async () => {
    // Each under its slot's claim (AFK-9370), and only while its record is still the one read.
    for (const [key, w] of slots) await holdingSlots([{ client: w.client, path: w.remoteKey }], () => forgetIfSame(key, w));
    log.warn("kiro-signin", `${account.name}'s Kiro slots were forgotten without being written empty, so the old holder's token stays at their paths until its hour ends`);
  });
  await reshapeAccount(account.id, (now) =>
    now.providerSettings.signIn
      ? { providerSettings: { ...now.providerSettings, signIn: { ...now.providerSettings.signIn, by: null, at: null, endedAt: null, fault: null } }, modelMap: now.modelMap }
      : null,
  );
  // Again once the mark names nobody: a renewal that read the account while this ran holds nothing either.
  nextGeneration(account.id);
  forgetAccessToken(account.id);
  await dropSignInExpiry(account.id);
}

// ---------------------------------------------------------------------------
// The Expiry register.

/** The service a sign-in's entry on the Expiry register names. */
export const EXPIRY_SERVICE = "Kiro";

const lapseOf = (accountName: string, holder: string) => `${accountName}'s sign-in, held by ${holder}`;

/** Point an account's mark at its entry on the register, or at none. */
async function markExpiry(accountId: string, expiry: number | null): Promise<void> {
  const { reshapeAccount } = await import("./store/bound/accounts");
  await reshapeAccount(accountId, (now) =>
    now.providerSettings.signIn ? { providerSettings: { ...now.providerSettings, signIn: { ...now.providerSettings.signIn, expiry } }, modelMap: now.modelMap } : null,
  );
}

/**
 * File a sign-in's entry on the Expiry register of afk's own product, the
 * one whose ops manager keeps the hub (term 4.1, settled with AFK-7460):
 * "<account>'s sign-in, held by <holder>", dated when it lapses at the
 * latest. The account's mark keeps the entry's id, so a rename or a holder
 * change finds it by that, never by the name. `earlier`, the entry of the
 * sign-in it replaces, goes first. Nothing on an installation with no
 * platform product, such as a Mac.
 */
export async function fileSignInExpiry(accountId: string, holder: string, lapsesAt: string, earlier: number | null = null): Promise<void> {
  const { getAccount } = await import("./store/bound/accounts");
  const { deleteExpiry, upsertExpiry } = await import("./store/bound/expiries");
  if (earlier !== null) await deleteExpiry(earlier);
  const productId = await platformProductId();
  const account = await getAccount(accountId);
  if (!productId || !account) return;
  const entry = await upsertExpiry({ service: EXPIRY_SERVICE, whatLapses: lapseOf(account.name, holder), productId, expiresAt: lapsesAt });
  await markExpiry(accountId, entry.id);
}

/** Remove a sign-in's entry from the Expiry register, by the id its mark keeps: its holder changed, so it's gone. */
export async function dropSignInExpiry(accountId: string): Promise<void> {
  const { getAccount } = await import("./store/bound/accounts");
  const expiry = (await getAccount(accountId))?.providerSettings.signIn?.expiry;
  if (expiry == null) return;
  const { deleteExpiry } = await import("./store/bound/expiries");
  await deleteExpiry(expiry);
  await markExpiry(accountId, null);
}

/** Write a renamed sign-in account's entry again under its new name, with the same date. */
export async function renameSignInExpiry(accountId: string): Promise<void> {
  const { getAccount } = await import("./store/bound/accounts");
  const { getExpiry } = await import("./store/bound/expiries");
  const account = await getAccount(accountId);
  const mark = account?.providerSettings.signIn;
  if (!account || !mark || mark.expiry == null) return;
  const entry = await getExpiry(mark.expiry);
  const holder = account.holder?.name;
  if (!entry || !holder || !entry.expiresAt) return;
  await fileSignInExpiry(accountId, holder, entry.expiresAt, entry.id);
}

async function platformProductId(): Promise<string | null> {
  const { listProducts } = await import("./store/bound/products");
  const { isPlatformProduct } = await import("./history/reach");
  return (await listProducts("active")).find(isPlatformProduct)?.id ?? null;
}
