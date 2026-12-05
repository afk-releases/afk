import { deviceCodePlatforms, servesStandIn } from "./click-op-device";
import type { ClickOpsFacts } from "./walls";
import { HOST_KINDS, INSPECT_METHODS, KEY_CHAR_SETS, keyShapesProblem, keyShapeText, type AccountReading, type DeclaredHost, type DeclaredPlatform, type Declarer, type KeyShape, type PlatformSpec } from "./domain/click-op-platforms";

export { HOST_KINDS, INSPECT_METHODS, KEY_CHAR_SETS };
export type { AccountReading, DeclaredAt, DeclaredHost, DeclaredPlatform, Declarer, HostKind, KeyShape, PlatformChange, PlatformSpec } from "./domain/click-op-platforms";

export { servesStandIn };

/**
 * The platforms click ops reach (AFK-10220, part 2 of the click ops plan):
 * each with the hosts its sign-in, console and assets load from, the page
 * afk's code reads the signed-in account from and how, and its sign-out.
 * A click op names a platform and adds only hosts of its own; the driver's
 * browser and its gateway variant hold the two together and nothing else.
 *
 * Seeded from the sign-in spike's table (AFK-10218, 26 Nov 2026): GitHub,
 * Vercel, AWS and Azure signed in through a cell's browser. Atlassian stays
 * off, since its sign-in page went blank behind a challenge host outside its
 * own domain. The spike read each platform's hosts; how afk reads the
 * account and signs out on each real platform is read again on the live
 * check (AFK-10229). A platform with no reading of its account would stop a
 * driver after every sign-in, so it stays in this table but out of afk's
 * browser (`BROWSER_PLATFORMS`, AFK-11783) until afk reads its account.
 *
 * A copy of afk serves a stand-in platform of its own (`/stand-in/`), on the
 * list only where this afk is a copy (`servesStandIn`: a pinned copy's
 * `AFK_TIER=1`, or a full copy's `AFK_STAND_INS=1`), for demos and the
 * journey's test, and never on a real board. Read on both sides.
 */



export interface ClickOpPlatform {
  /** Its name, as a click op names it: "GitHub". */
  name: string;
  /** The exact hosts every click op on it reaches: its sign-in, console and asset hosts. */
  hosts: string[];
  /**
   * Hosts a click op on it names itself, by the shape they take, where they
   * depend on the client (AWS's own access portal, a region): never reached
   * unless the click op names one.
   */
  ownHosts?: string[];
  /** Where its sign-in opens. */
  signIn: string;
  /** The page afk's code reads the signed-in account from, and how; null where afk has no reading of it yet. */
  account: { url: string; read: AccountReading } | null;
  /** Its sign-out: the page, and the button afk presses there where the page asks for one; null where it offers none afk knows. */
  signOut: { url: string; press?: string } | null;
  /** The copy's own stand-in, served by afk itself at this origin. */
  standIn?: { origin: string };
  /**
   * Each host with its kind and, where the gateway inspects it, the methods
   * and paths it admits (AFK-11816): a declared platform's. afk's built-ins
   * leave it out, every host of theirs their own and tunnelled.
   */
  kinds?: DeclaredHost[];
  /** Who declared it, and whose Security lead approved it, for a declared platform; absent on afk's built-ins. */
  declared?: Declarer;
  /**
   * The shapes of the keys its pages show, where its declaration names them
   * (AFK-11820): the driver's redaction applies them, and only then may a
   * click op on a declared platform keep a key. A built-in's keys are afk's
   * own patterns (`redaction.ts`).
   */
  keyShapes?: KeyShape[];
}



/**
 * The platforms a click op's run signs in to by device code (part 6 of the
 * click ops plan, AFK-10223): the rows of its fixed list switched on
 * (`DEVICE_CODE_PROVIDERS`), so a row switched on reaches the briefs with
 * nothing more, as AWS's and Google's did (AFK-10227, AFK-11666).
 */
export const DEVICE_CODE_PLATFORMS: readonly string[] = deviceCodePlatforms();

/** afk's built-in platforms, those it can't yet drive a browser on among them. */
export const CLICK_OP_PLATFORMS: readonly ClickOpPlatform[] = [
  {
    name: "GitHub",
    hosts: ["github.com", "github.githubassets.com", "avatars.githubusercontent.com"],
    signIn: "https://github.com/login",
    // Every signed-in page of GitHub's names its user here.
    account: { url: "https://github.com/settings/profile", read: { kind: "meta", name: "user-login" } },
    signOut: { url: "https://github.com/logout", press: 'form[action="/logout"] [type="submit"]' },
  },
  {
    name: "Vercel",
    hosts: ["vercel.com", "assets.vercel.com"],
    signIn: "https://vercel.com/login",
    account: { url: "https://vercel.com/api/user", read: { kind: "json", path: ["user", "username"] } },
    signOut: { url: "https://vercel.com/logout" },
  },
  {
    name: "AWS",
    hosts: [],
    // The client's own access portal and its region's hosts, matched as the Kiro sign-in matches its hosts.
    ownHosts: ["<name>.awsapps.com", "<region>.signin.aws", "portal.sso.<region>.amazonaws.com", "assets.sso-portal.<region>.amazonaws.com"],
    signIn: "https://signin.aws.amazon.com/",
    account: null,
    signOut: null,
  },
  {
    name: "Azure",
    hosts: ["portal.azure.com", "login.microsoftonline.com", "aadcdn.msauth.net", "hosting.portal.azure.net", "reactblade.portal.azure.net"],
    signIn: "https://portal.azure.com/",
    account: null,
    signOut: { url: "https://login.microsoftonline.com/common/oauth2/v2.0/logout" },
  },
];

/**
 * afk's built-ins as list_click_op_platforms answers them under `afk_own`:
 * the tool, and the eval suite's stand-ins for it, read this one shape
 * (AFK-13202).
 */
export function afkOwnPlatforms(): { name: string; hosts: string[]; hosts_a_click_op_names?: string[] }[] {
  return CLICK_OP_PLATFORMS.map((p) => ({ name: p.name, hosts: p.hosts, ...(p.ownHosts ? { hosts_a_click_op_names: p.ownHosts } : {}) }));
}

/** Whether afk's code reads the account a platform's page is signed in as, which a driver checks before any press. */
export function readsAccount(platform: ClickOpPlatform): boolean {
  return platform.account !== null;
}

/**
 * The built-ins a click op in afk's browser may name on a real board: those
 * whose signed-in account afk reads (AFK-11783). The briefs, file_ask and
 * Approve all read this one list, so none offers a platform whose every run
 * would stop after its sign-in.
 */
export const BROWSER_PLATFORMS: readonly ClickOpPlatform[] = CLICK_OP_PLATFORMS.filter(readsAccount);

/** The Click ops switch on, with afk's browser platforms and device-code ones, as a real board's spawn reads it (AFK-10228). */
export const CLICK_OPS_ON_FACTS: ClickOpsFacts = { on: true, platforms: BROWSER_PLATFORMS.map((p) => p.name), deviceCode: DEVICE_CODE_PLATFORMS };

/** The stand-in platform's name, as a seeded click op names it. */
export const STAND_IN_PLATFORM = "Stand-in";

/** The stand-in's paths on the copy's own host: all a driver's variant admits there. */
export const STAND_IN_PATH = "/stand-in/";

/** The accounts the stand-in knows, and their passwords: fixtures, on a copy alone. */
export const STAND_IN_ACCOUNTS: Readonly<Record<string, string>> = { "fixture-admin": "stand-in", "fixture-other": "stand-in" };

/**
 * The shape of the API key the stand-in's keys page makes (AFK-11820): a
 * prefix no pattern of afk's own matches, so only a declaration naming it
 * hides it, as `seed-tier.mts`'s box office does.
 */
export const STAND_IN_API_KEY_SHAPE: KeyShape = { prefix: "fxbo_", chars: "alphanumeric", min: 40, max: 40 };

/** The element of the stand-in's account page whose text is the signed-in account. */
export const STAND_IN_ACCOUNT_SELECTOR = "[data-stand-in-account]";

/**
 * Where a driver or a run reaches the copy's own stand-in: the board's origin, but on a
 * full copy the one its chart names for the door inside the cluster
 * (`AFK_STAND_IN_RUN_ORIGIN`, AFK-11432), since the board's origin there is
 * the port a person's browser is forwarded on. Only on the board's own
 * host, so the gateway entry and the platform or provider name the one host.
 */
export function standInRunOrigin(origin: string, env: Record<string, string | undefined>): string | { refused: string } {
  const board = new URL(origin);
  const raw = env.AFK_STAND_IN_RUN_ORIGIN?.trim();
  if (!raw) return board.origin;
  const run = urlOf(raw);
  if (!run || !httpsOnHost(run, board.hostname)) return { refused: `AFK_STAND_IN_RUN_ORIGIN (${raw}) is not an https origin on the board's own host, ${board.hostname}` };
  return run.origin;
}

function urlOf(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function httpsOnHost(url: URL, host: string): boolean {
  return url.protocol === "https:" && url.hostname.toLowerCase() === host.toLowerCase();
}

/**
 * Where a platform on the copy's own host finds its stand-in pages, the
 * built-in stand-in's and a declared one's alike: `standInRunOrigin`, the
 * door's origin inside the cluster on a full copy, which the cell's gateway
 * reaches (AFK-12263); null on a board serving no stand-ins, or naming a run
 * origin off its own host.
 */
export function standInOriginHere(origin: string | null, env: Env = process.env): string | null {
  if (!origin || !servesStandIn(env)) return null;
  const at = standInRunOrigin(origin, env);
  return typeof at === "string" ? at : null;
}

/** A copy's stand-in, served on its own origin. */
export function standInPlatform(origin: string): ClickOpPlatform {
  const base = origin.replace(/\/+$/, "");
  return {
    name: STAND_IN_PLATFORM,
    hosts: [new URL(base).hostname.toLowerCase()],
    signIn: `${base}${STAND_IN_PATH}sign-in`,
    account: { url: `${base}${STAND_IN_PATH}account`, read: { kind: "text", selector: STAND_IN_ACCOUNT_SELECTOR } },
    signOut: { url: `${base}${STAND_IN_PATH}sign-out`, press: 'form[action$="/stand-in/sign-out"] [type="submit"]' },
    standIn: { origin: base },
  };
}

type Env = Record<string, string | undefined>;

/**
 * The platforms a click op in afk's browser may name here: the real ones it
 * reads the account of, then those `declared` for its product (its
 * client's, then its own, as `declaredPlatforms` reads them, AFK-11816),
 * and on a copy its stand-in where `standInOriginHere` finds it.
 */
export function platformsHere(origin: string | null, env: Env = process.env, declared: readonly ClickOpPlatform[] = []): ClickOpPlatform[] {
  const standIn = standInOriginHere(origin, env);
  return standIn ? [...BROWSER_PLATFORMS, ...declared, standInPlatform(standIn)] : [...BROWSER_PLATFORMS, ...declared];
}

/** Whether a name is one of afk's own platforms, those its browser offers or not, or a copy's stand-in, rather than a declared one's. */
export function isBuiltIn(name: string): boolean {
  const want = name.trim().toLowerCase();
  return [...CLICK_OP_PLATFORMS.map((p) => p.name), STAND_IN_PLATFORM].some((n) => n.toLowerCase() === want);
}

/** The platform a click op names, matched without case, or null where none here is called that. */
export function platformNamed(name: string, platforms: readonly ClickOpPlatform[]): ClickOpPlatform | null {
  const want = name.trim().toLowerCase();
  return platforms.find((p) => p.name.toLowerCase() === want) ?? null;
}

const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** A host as a click op names it, lower-cased, or null where it isn't one: no scheme, port, path or wildcard. */
export function hostName(raw: string): string | null {
  const h = raw.trim().toLowerCase().replace(/\.$/, "");
  return HOST.test(h) ? h : null;
}

/**
 * The hosts a driver for this click op reaches: its platform's, then its
 * own, each once. Null with why where one of its own isn't a host name, or
 * is an afk board's (decision 14): a driver signed in there could answer
 * Inbox items. Only a copy's stand-in is served by afk, on that copy alone.
 */
export function driverHosts(platform: ClickOpPlatform, own: readonly string[], afkHosts: readonly string[]): { hosts: string[] } | { refused: string } {
  const boards = new Set(afkHosts.map((h) => h.toLowerCase()));
  const hosts = [...platform.hosts];
  for (const raw of own) {
    const h = hostName(raw);
    if (!h) return { refused: `${JSON.stringify(raw)} is not a host name a click op can name` };
    if (boards.has(h) && !(platform.standIn && platform.hosts.includes(h))) return { refused: `${h} is an afk board's own host, which no click op's browser reaches` };
    if (!hosts.includes(h)) hosts.push(h);
  }
  for (const h of hosts) {
    if (boards.has(h) && !platform.standIn) return { refused: `${h} is an afk board's own host, which no click op's browser reaches` };
  }
  return { hosts };
}

/** The origins the driver's browser may request, one per host: https, but for a copy's stand-in on its own origin. */
export function allowedOrigins(platform: ClickOpPlatform, hosts: readonly string[]): string[] {
  const own = platform.standIn ? new URL(platform.standIn.origin) : null;
  return hosts.map((h) => (own && own.hostname.toLowerCase() === h ? own.origin : `https://${h}`));
}

/* ---------- declared platforms (AFK-11816) ---------- */

/** The most a declared platform's name may be, so the chip by the ask's ref holds it. */
export const PLATFORM_NAME_MAX = 40;

/** A meta tag's name afk's code puts inside a CSS string (`accountExpression`): a plain identifier, nothing to escape. */
const META_NAME = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;

/** A path prefix an inspected host admits: plain characters from a leading slash. */
const PATH_PREFIX = /^\/[A-Za-z0-9/_.~-]{0,199}$/;

/** What a declaration's check needs of the world: the afk boards' own hosts, and on a copy that serves the stand-ins, its origin. */
export interface DeclarationWorld {
  afkHosts: readonly string[];
  /** The copy's own origin where it serves the stand-ins; null on a real board. */
  standInOrigin: string | null;
}

/** The world a declaration is checked in, worked out once: the copy's stand-in origin and host, the boards' hosts, and the hosts read so far. */
interface Declaring {
  standIn: string | null;
  standInHost: string | null;
  boards: Set<string>;
  seen: Set<string>;
}

/** The first refusal a list of checks gives, or null. */
function firstOf(checks: readonly (() => string | null)[]): string | null {
  for (const check of checks) {
    const why = check();
    if (why) return why;
  }
  return null;
}

/** A URL, or null where it isn't one. */
function urlOrNull(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

/** A selector afk's code puts in a page: 1 to 200 characters on one line. */
function selectorOk(s: unknown): boolean {
  return typeof s === "string" && s.trim() !== "" && s.length <= 200 && !/[\n\r]/.test(s);
}

/** A JSON path afk's code reads: one to eight field names of 1 to 64 characters. */
function pathOk(path: unknown): boolean {
  return Array.isArray(path) && path.length >= 1 && path.length <= 8 && path.every((k) => typeof k === "string" && k.length >= 1 && k.length <= 64);
}

/** Whether afk's code takes each reading, and the refusal where it doesn't. */
const READINGS: Record<AccountReading["kind"], { ok: (r: Record<string, unknown>) => boolean; why: (r: Record<string, unknown>) => string }> = {
  meta: { ok: (r) => META_NAME.test(String(r.name ?? "")), why: (r) => `the meta name ${JSON.stringify(r.name)} of its account reading is not a plain identifier` },
  text: { ok: (r) => selectorOk(r.selector), why: () => "the selector of its account reading is empty, longer than 200 characters or on more than one line" },
  json: { ok: (r) => pathOk(r.path), why: () => "the JSON path of its account reading is not one to eight field names" },
};

/** Why afk's code can't read the account this way, or null. */
function readingProblem(read: AccountReading): string | null {
  const taken = READINGS[read?.kind];
  if (!taken) return "its account reading is none of a meta tag, an element's text or a JSON field";
  const r = read as unknown as Record<string, unknown>;
  return taken.ok(r) ? null : taken.why(r);
}

/** Why a declared platform's name is refused: 1 to 40 characters on one line, and none of afk's own. */
function nameProblem(name: string): string | null {
  const n = name.trim();
  if (!new RegExp(`^[^\\n\\r\\t]{1,${PLATFORM_NAME_MAX}}$`).test(n)) return `a platform's name is 1 to ${PLATFORM_NAME_MAX} characters on one line, not ${JSON.stringify(name)}`;
  return isBuiltIn(n) ? `${n} is the name of one of afk's own platforms: declare yours under a name of its own` : null;
}

/** Methods an inspected host admits: one at least, each among those afk takes. */
function methodsOk(methods: unknown): boolean {
  return Array.isArray(methods) && methods.length > 0 && methods.every((m) => (INSPECT_METHODS as readonly string[]).includes(m));
}

/** Path prefixes an inspected host admits: 1 to 10, each plain from a leading slash. */
function prefixesOk(paths: unknown): boolean {
  return Array.isArray(paths) && paths.length >= 1 && paths.length <= 10 && paths.every((p) => typeof p === "string" && PATH_PREFIX.test(p));
}

/** Why an inspected host's rules are refused: methods afk admits, and 1 to 10 plain path prefixes, never on the copy's own stand-in host. */
function inspectProblem(h: string, inspect: DeclaredHost["inspect"], w: Declaring): string | null {
  if (!inspect) return null;
  if (!methodsOk(inspect.methods)) return `${h} is inspected to methods among ${INSPECT_METHODS.join(", ")}`;
  if (!prefixesOk(inspect.paths)) return `${h} is inspected to 1 to 10 path prefixes, each from a leading slash in plain characters`;
  return h === w.standInHost ? `${h} is the copy's own stand-in host, which afk inspects to its /stand-in/ paths itself` : null;
}

/** Why one declared host is refused: not exact, declared twice, of no kind, an afk board's, or inspected wrongly. */
function hostProblem(d: DeclaredHost, w: Declaring): string | null {
  const h = typeof d?.host === "string" ? hostName(d.host) : null;
  if (!h) return `${JSON.stringify(d?.host)} is not an exact host name: no scheme, port, path or wildcard`;
  const standInOwn = h === w.standInHost && d.kind === "own";
  return firstOf([
    () => (w.seen.has(h) ? `${h} is declared twice` : null),
    () => ((HOST_KINDS as readonly string[]).includes(d.kind) ? null : `${h}'s kind is one of ${HOST_KINDS.join(", ")}, not ${JSON.stringify(d.kind)}`),
    () => (w.boards.has(h) && !standInOwn ? `${h} is an afk board's own host, which no click op's browser reaches` : null),
    () => inspectProblem(h, d.inspect, w),
  ]);
}

/** Why a declaration's hosts are refused: 1 to 30, each as `hostProblem` reads it, and one at least its own. */
function hostsProblem(hosts: readonly DeclaredHost[], w: Declaring): string | null {
  const count = Array.isArray(hosts) ? hosts.length : 0;
  if (count < 1) return "a platform declares the hosts its pages need, each with its kind";
  if (count > 30) return "a platform declares 30 hosts at most";
  for (const d of hosts) {
    const why = hostProblem(d, w);
    if (why) return why;
    w.seen.add(hostName(d.host)!);
  }
  return hosts.some((d) => d.kind === "own") ? null : "a platform declares at least one host of its own (kind own)";
}

/** Why a page that is https on the default port is refused: off its declared hosts. */
function httpsProblem(what: string, raw: string, u: URL, hosts: ReadonlySet<string>): string | null {
  if (u.protocol !== "https:" || u.port) return `its ${what} ${raw} is not https on the default port`;
  return hosts.has(u.hostname.toLowerCase()) ? null : `its ${what} ${raw} is not on one of its own hosts`;
}

/** A URL afk's browser may open for a declared platform: https on one of its hosts, or a copy's own stand-in page there. */
function pageProblem(what: string, raw: unknown, w: Declaring): string | null {
  const text = typeof raw === "string" ? raw : "";
  const u = urlOrNull(text);
  if (!u) return `its ${what} ${JSON.stringify(raw)} is not a URL`;
  if (u.username || u.password) return `its ${what} carries a user or password, which no page afk opens may`;
  if (w.standIn && text.startsWith(`${w.standIn}${STAND_IN_PATH}`)) return null;
  return httpsProblem(what, text, u, w.seen);
}

/** Why a platform on the copy's own host is refused: it opens anything but its `/stand-in/` pages. */
function standInPagesProblem(pages: readonly unknown[], w: Declaring): string | null {
  if (!w.standInHost || !w.seen.has(w.standInHost)) return null;
  const prefix = `${w.standIn}${STAND_IN_PATH}`;
  return pages.every((u) => typeof u === "string" && u.startsWith(prefix)) ? null : "a platform on the copy's own host opens only its /stand-in/ pages";
}

/** Why a declaration's pages are refused: each named, https on its hosts, the stand-in's alone on the copy's own host. */
function pagesProblem(spec: PlatformSpec, w: Declaring): string | null {
  if (!spec.account || !spec.signOut) return "a platform names its sign-in, the page afk reads the signed-in account from and how, and its sign-out";
  const pages: [string, unknown][] = [
    ["sign-in", spec.signIn],
    ["account page", spec.account.url],
    ["sign-out", spec.signOut.url],
  ];
  return standInPagesProblem(pages.map(([, raw]) => raw), w) ?? firstOf(pages.map(([what, raw]) => () => pageProblem(what, raw, w)));
}

/** Why its sign-out's press is refused: a selector afk's code takes, where it names one. */
function pressProblem(press: unknown): string | null {
  return press === undefined || selectorOk(press) ? null : "its sign-out press is a selector of 200 characters at most, on one line";
}

/**
 * Why a declaration is refused before any hold (AFK-11816, the Security
 * standard's *Click ops*), or null: a name of 1 to 40 characters no built-in
 * has; exact hosts, each of a kind, none an afk board's; an inspected host's
 * methods and path prefixes; its sign-in, account and sign-out pages each
 * https on its own hosts; an account reading afk's code takes; and the
 * shapes of its keys, where it names any (AFK-11820, `keyShapesProblem` in
 * `domain/click-op-platforms.ts`). On a copy that serves the stand-ins, its
 * own host and `/stand-in/` pages are admitted as the stand-in's are, and
 * never on a real board. A clash with another declaration's name is the
 * store's to read.
 */
export function declarationProblem(name: string, spec: PlatformSpec, world: DeclarationWorld): string | null {
  const standIn = world.standInOrigin?.replace(/\/+$/, "") ?? null;
  const w: Declaring = { standIn, standInHost: standIn ? new URL(standIn).hostname.toLowerCase() : null, boards: new Set(world.afkHosts.map((h) => h.toLowerCase())), seen: new Set() };
  return firstOf([
    () => nameProblem(name),
    () => hostsProblem(spec.hosts, w),
    () => pagesProblem(spec, w),
    () => readingProblem(spec.account.read),
    () => pressProblem(spec.signOut.press),
    () => keyShapesProblem(spec.keyShapes),
  ]);
}

/** A declared host's rules in the gateway's terms: each method, and each path prefix as an anchored pattern. */
export function inspectRules(inspect: NonNullable<DeclaredHost["inspect"]>): { methods: string[]; path: string }[] {
  return inspect.paths.map((p) => ({ methods: [...inspect.methods], path: `^${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*` }));
}


/**
 * Why a click op keeping a key on this platform is refused, or null
 * (decision 21, AFK-11820): a declared platform names the shape of its keys
 * before afk's redaction can hide one from the driver. A built-in's keys are
 * afk's own patterns.
 */
export function keepsRefusal(platform: ClickOpPlatform, keeps: readonly unknown[]): string | null {
  if (!platform.declared || platform.keyShapes?.length) return null;
  return keeps.length ? declaredKeepsRefusal(platform) : null;
}

/** The words for a click op keeping a key on a declared platform that names no shape of its keys. */
export function declaredKeepsRefusal(platform: ClickOpPlatform): string {
  return `a click op on ${platform.name}, a platform ${platform.declared?.name ?? "a product or client"} declared, keeps no key: its declaration names no shape of its keys, so afk's redaction couldn't hide one from the driver. File it without keeps, or propose the platform again with its key_shapes`;
}

/** A host's kind on a platform: as declared, else its own (a built-in's, and the click op's own hosts). */
export function kindOf(platform: ClickOpPlatform, host: string): DeclaredHost {
  return platform.kinds?.find((k) => k.host === host) ?? { host, kind: "own" };
}

/* ---------- a declaration's hold (AFK-11816, rows H1 and H2) ---------- */

/** The repo name a declaration's guardrail hold carries, as an allow-list change's carries `allow-list`. */
export const PLATFORM_HOLD_REPO = "click-op-platforms";

/** What a declaration does, as its hold and Audit name it (row H1). */
export function platformChangeWhat(action: "add" | "change" | "remove", name: string, atName: string): string {
  if (action === "add") return `Declare ${name} as a click-op platform for ${atName}`;
  if (action === "remove") return `Remove ${name} from the click-op platforms of ${atName}`;
  return `Change ${name}, a click-op platform of ${atName}`;
}

/** How afk's code reads the account, in words: "a meta tag named user-login". */
function readingWords(read: AccountReading): string {
  if (read.kind === "meta") return `a meta tag named ${read.name}`;
  if (read.kind === "text") return `an element's text, ${read.selector}`;
  return `a JSON field, ${read.path.join(".")}`;
}

/** A declared host in a line: "challenge: www.google.com, inspected, only GET, POST /recaptcha/". */
export function hostLine(d: DeclaredHost): string {
  return d.inspect ? `${d.kind}: ${d.host}, inspected, only ${d.inspect.methods.join(", ")} ${d.inspect.paths.join(", ")}` : `${d.kind}: ${d.host}, tunnelled`;
}

/** A declaration's lines, as its diff compares them. */
function specLines(s: PlatformSpec): string[] {
  return [
    `Signs in at ${s.signIn}`,
    `Account from ${s.account.url}, read from ${readingWords(s.account.read)}`,
    `Signs out at ${s.signOut.url}${s.signOut.press ? `, pressing ${s.signOut.press}` : ""}`,
    ...s.hosts.map(hostLine),
    ...(s.keyShapes ?? []).map((k) => `Shows keys shaped ${keyShapeText(k)}`),
  ];
}

/**
 * A declaration's change as a diff (row H2), which the Security lead reads
 * as it reads an allow-list change's: one file, the declaration as it
 * stands and as it would be, line by line.
 */
export function platformChangeDiff(c: { name: string; at: { scope: "product" | "client"; name: string }; spec: PlatformSpec; before: PlatformSpec | null; why: string }): string {
  const file = `click-op-platforms/${c.name}`;
  const lines = [
    `diff --git a/${file} b/${file}`,
    `--- ${file}, as ${c.at.name} declares it today`,
    "+++ as it would be",
    "@@ as it stands, and as it would be @@",
    ...changedLines(c.before ? specLines(c.before) : [], specLines(c.spec)),
    ...(c.before ? [] : [" (not declared today)"]),
    ...(c.why ? [` Why: ${c.why}`] : []),
    ...(c.at.scope === "client" ? [` Every product of ${c.at.name} may name it; their Security leads are told.`] : []),
  ];
  return `${lines.join("\n")}\n`;
}

/** Lines as a diff gives them: those gone with a minus, then each line as it would be, kept or added. */
function changedLines(before: readonly string[], after: readonly string[]): string[] {
  return [...before.filter((l) => !after.includes(l)).map((l) => `-${l}`), ...after.map((l) => (before.includes(l) ? ` ${l}` : `+${l}`))];
}

