import type { ClickOpAws } from "./domain/click-ops";

/**
 * A click op's run that signs itself in by device code (AFK-10223, part 6
 * of the click ops plan; the Security standard's *Click ops › A device-code
 * run*): the providers a run may sign in with, each with the fixed command
 * afk's entrypoint runs, the public client that command signs in as, the
 * verification pages a link it prints may name and the hosts the run
 * reaches; and how afk reads the code and the link from the run's output.
 * Read on both sides: the pane names a provider's hosts before Approve.
 *
 * - **The sign-in happens in the run's own pod,** with the platform's own
 *   command line, whose cache keeps the token on a memory-backed volume. afk's
 *   server reads only the user code, the link, the account the entrypoint
 *   read and the exit status from the sign-in's lines, and keeps the
 *   script's own lines, redacted, as the run's output (AFK-10227).
 * - **A link is shown only where it names one of its provider's
 *   verification pages,** matched whole: its origin and path exactly, with
 *   no credentials. Any other link is never shown, and a run whose output
 *   names none of them shows nothing and is refused.
 * - **Azure, GitHub and AWS** run on afk's shell image, which carries `az`,
 *   `gh` and `aws` (AFK-10227). AWS signs in through IAM Identity Center,
 *   whose start URL, region, account and role the click op names, so its
 *   verification pages and hosts are worked out from them (`awsProvider`).
 * - **Google hands a code back** (AFK-11666, AFK-11904): `gcloud`, on the
 *   shell image too, prints a link and waits for the code Google's page
 *   shows once the person signs in. afk shows the link whole, query
 *   included, only on Google's own page for gcloud's own client and
 *   redirect (`codeBack`), and the approver pastes the code in the pane,
 *   which reaches the run's pod by a Secret of that run's alone
 *   (`RUN_CODE_DIR`). PKCE keeps its verifier in the pod.
 * - **A copy's stand-in identity provider** (`/stand-in/device`) is on the
 *   list only where this afk is a copy, served at the copy's own origin, and
 *   its command is afk's own (`STAND_IN_CLI`), run on the cell's Node image.
 */

export type DeviceImage = "shell" | "node";

export interface DeviceCodeProvider {
  /** As a click op names it in `device_code_provider`. */
  name: string;
  /** Why a run can't sign in with it yet; absent where it can. */
  off?: string;
  /** Its command line, by the name a person types it: what a Command for its acts would put in their terminal (AFK-10227). */
  cli: string;
  /** The image its command line runs on: afk's shell image, or the cell's Node image. */
  image: DeviceImage;
  /** The pages a link may name, each an origin and a path, matched whole. */
  verification: string[];
  /** The public client its fixed command signs in as, by name: the platform's own command line, so no other client's link is ever read. */
  client: string;
  /** The hosts the run reaches: its sign-in's and the APIs its command line calls. */
  hosts: string[];
  /**
   * The shape of a host a click op may add beside `hosts`, for the services
   * its script calls, where the platform's APIs are a host a service
   * (AFK-10227, the Security standard's *Click ops*); absent where it may
   * add none.
   */
  serviceHost?: RegExp;
  /** The scope its sign-in asks, in words: the narrowest the platform's command line offers. */
  scope: string;
  /** The fixed sign-in, in the entrypoint's shell. */
  signIn: string;
  /** What prints the signed-in account, alone, on its first line. */
  account: string;
  signOut: string;
  /** The user code in what its sign-in prints. */
  code: RegExp;
  /**
   * Where its sign-in hands a code back rather than showing one to enter
   * (AFK-11666): the parameters its link must carry, each matched exactly,
   * and what it prints as it asks for the code. Its link is shown whole,
   * query included, since the page can't sign in without it.
   */
  codeBack?: { query: Record<string, string>; asks: RegExp };
  /** The shape of `serviceHost`, in words, for the refusal of a host outside it. */
  serviceWords?: string;
}

/** The page Google's sign-in links to: its OAuth authorization endpoint (AFK-11904). */
const GOOGLE_SIGN_IN_PAGE = "https://accounts.google.com/o/oauth2/auth";

/** The Google Cloud CLI's public OAuth client, the only one a Google run's link may name (AFK-11904). */
export const GCLOUD_CLIENT_ID = "32555940559.apps.googleusercontent.com";

/**
 * A Google API a script may call: `<service>.googleapis.com`, no further
 * label, but none of the hosts that serve or take content a customer names
 * (AFK-11904): Cloud Storage's (`storage`, `firebasestorage`,
 * `content-storage`, path-style buckets) and `www`, which serves more than
 * one API, so a signed-in run never sends anything to a bucket someone
 * outside owns.
 */
export const GOOGLE_SERVICE_HOST = /^(?!(?:storage|www|firebasestorage|content-storage)\.)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.googleapis\.com$/;

/** The providers a run may sign in with on a real board, in the order the ops manager's brief names them. */
export const DEVICE_CODE_PROVIDERS: readonly DeviceCodeProvider[] = [
  {
    name: "Azure",
    cli: "az",
    image: "shell",
    verification: ["https://microsoft.com/devicelogin", "https://login.microsoft.com/device", "https://login.microsoftonline.com/common/oauth2/deviceauth"],
    // The Azure CLI's own public client, which `az login` always signs in as.
    client: "Azure CLI",
    hosts: ["login.microsoftonline.com", "management.azure.com", "graph.microsoft.com"],
    scope: "Azure Resource Manager alone, the scope `az login` asks and Terraform's azurerm provider needs",
    signIn: "az login --use-device-code --allow-no-subscriptions --output none",
    account: "az account show --query user.name --output tsv",
    signOut: "az logout",
    code: /enter the code ([A-Z0-9]{6,12})\b/,
  },
  {
    name: "GitHub",
    cli: "gh",
    image: "shell",
    verification: ["https://github.com/login/device"],
    // The GitHub CLI's own OAuth app.
    client: "GitHub CLI",
    hosts: ["github.com", "api.github.com"],
    scope: "repo, read:org and gist, the least `gh auth login` asks",
    signIn: "BROWSER=true gh auth login --hostname github.com --git-protocol https --web --skip-ssh-key < /dev/null",
    account: "gh api user --jq .login",
    signOut: "gh auth logout --hostname github.com",
    code: /one-time code: ([A-Z0-9]{4}-[A-Z0-9]{4})\b/,
  },
  {
    // A template: an AWS click op's own start URL and region give its pages and hosts (`awsProvider`).
    name: "AWS",
    cli: "aws",
    image: "shell",
    verification: [],
    // The AWS CLI registers an OIDC client of its own at each sign-in, so no client id is fixed: the link's shape is (the Security standard's *Click ops*).
    client: "AWS CLI",
    hosts: [],
    scope: "sso:account:access alone, the scope `aws sso login` registers, for the one account and role the click op names",
    signIn: "false",
    account: "false",
    signOut: "true",
    code: /Then enter the code:\s+([A-Z0-9]{4}-[A-Z0-9]{4})\b/,
  },
  {
    name: "Google",
    cli: "gcloud",
    image: "shell",
    verification: [GOOGLE_SIGN_IN_PAGE],
    // The Google Cloud CLI's own OAuth client, which `gcloud auth login` always signs in as, and the page Google hands its code back on.
    client: "Google Cloud CLI",
    hosts: ["oauth2.googleapis.com"],
    serviceHost: GOOGLE_SERVICE_HOST,
    serviceWords: "<service>.googleapis.com with no further label, never storage, www or another host serving content a customer names",
    scope: "openid, userinfo.email, cloud-platform, appengine.admin, sqlservice.login and compute, what `gcloud auth login` asks",
    signIn: `afk_code | gcloud auth login --no-launch-browser --brief`,
    account: "gcloud config get-value account",
    signOut: "gcloud auth revoke --all --quiet",
    code: /$^/,
    codeBack: { query: { client_id: GCLOUD_CLIENT_ID, redirect_uri: "https://sdk.cloud.google.com/authcode.html" }, asks: /Go to the following link in your browser/ },
  },
];

/** The providers a run signs in with now: the rows switched on, which the briefs' sourcing order names. */
export function deviceCodePlatforms(providers: readonly DeviceCodeProvider[] = DEVICE_CODE_PROVIDERS): string[] {
  return providers.filter((p) => !p.off).map((p) => p.name);
}

/** Where an AWS click op signs in (AFK-10227), as the click op names it. */
export type AwsSso = ClickOpAws;

/** An AWS region's name: `eu-west-2`, `us-gov-west-1`. */
const AWS_REGION = "[a-z]{2}(?:-gov|-iso[a-z]?)?-[a-z]+-[0-9]";

/** A start URL: one label under awsapps.com, at `/start` (the Security standard's *Click ops*, AFK-11668). */
const AWS_START_URL = /^https:\/\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.awsapps\.com\/start\/?(?:#\/?)?$/;

/**
 * An AWS service endpoint a script may call: `<service>.amazonaws.com` or
 * `<service>.<region>.amazonaws.com`, no further label, since amazonaws.com
 * also carries hosts a customer names (a bucket, an API Gateway id, a load
 * balancer, an instance), which a signed-in run must never reach
 * (AFK-11668).
 */
export const AWS_SERVICE_HOST = new RegExp(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.${AWS_REGION})?\\.amazonaws\\.com$`);

/** The start URL as afk keeps it, `https://<label>.awsapps.com/start`, or null where it is none. */
export function awsStartUrl(raw: string): string | null {
  const m = AWS_START_URL.exec(raw.trim().toLowerCase());
  return m ? `https://${m[1]}.awsapps.com/start` : null;
}

/** Each field an AWS click op's sign-in names, its test, and the words that refuse it. */
const AWS_SSO_CHECKS: readonly [(aws: AwsSso) => boolean, (aws: AwsSso) => string][] = [
  [(a) => awsStartUrl(a.startUrl) !== null, (a) => `${a.startUrl} is not an IAM Identity Center start URL: https://<one label>.awsapps.com/start`],
  [(a) => new RegExp(`^${AWS_REGION}$`).test(a.region), (a) => `${a.region} is not an AWS region`],
  [(a) => /^[0-9]{12}$/.test(a.accountId), (a) => `${a.accountId} is not an AWS account id, its 12 digits`],
  [(a) => /^[A-Za-z0-9+=,.@_-]{1,32}$/.test(a.role), (a) => `${a.role} is not a permission set's name`],
];

/** Why an AWS click op's sign-in is refused, or null where each field is one AWS takes. */
export function awsSsoRefusal(aws: AwsSso | undefined): string | null {
  if (!aws) return "an AWS click op names its IAM Identity Center sign-in: aws's start_url, region, account_id and role";
  const failed = AWS_SSO_CHECKS.find(([ok]) => !ok(aws));
  return failed ? failed[1](aws) : null;
}

/**
 * The AWS row for one click op's sign-in (AFK-10227): the device page for
 * its region, or its start URL's own; the region's sign-in and STS hosts;
 * afk's fixed config in the run's home, from the fields as `AFK_AWS_*`, and
 * the sign-in; the account read as the Identity Center user the session is
 * named for, the last part of the caller's ARN.
 */
export function awsProvider(aws: AwsSso): DeviceCodeProvider {
  const base = DEVICE_CODE_PROVIDERS.find((p) => p.name === "AWS")!;
  const start = awsStartUrl(aws.startUrl) ?? aws.startUrl;
  const config = [
    "[sso-session afk]",
    "sso_start_url = %s",
    "sso_region = %s",
    "sso_registration_scopes = sso:account:access",
    "",
    "[profile afk]",
    "sso_session = afk",
    "sso_account_id = %s",
    "sso_role_name = %s",
    "region = %s",
  ].join("\\n");
  return {
    ...base,
    verification: [`${start}#/device`, `https://device.sso.${aws.region}.amazonaws.com`],
    hosts: [`oidc.${aws.region}.amazonaws.com`, `portal.sso.${aws.region}.amazonaws.com`, `sts.${aws.region}.amazonaws.com`],
    serviceHost: AWS_SERVICE_HOST,
    signIn: [
      "export AWS_PROFILE=afk AWS_PAGER= AWS_CLI_AUTO_PROMPT=off",
      'mkdir -p "$HOME/.aws"',
      `printf '${config}\\n' "$AFK_AWS_START_URL" "$AFK_AWS_REGION" "$AFK_AWS_ACCOUNT_ID" "$AFK_AWS_ROLE" "$AFK_AWS_REGION" > "$HOME/.aws/config"`,
      "aws sso login --sso-session afk --use-device-code --no-browser",
    ].join(" && "),
    account: "aws sts get-caller-identity --query Arn --output text | sed 's#.*/##'",
    signOut: "aws sso logout",
  };
}

/** What a run on AWS is told of its sign-in, each as afk keeps it. */
export function awsEnv(aws: AwsSso): Record<string, string> {
  return { AFK_AWS_START_URL: awsStartUrl(aws.startUrl) ?? aws.startUrl, AFK_AWS_REGION: aws.region, AFK_AWS_ACCOUNT_ID: aws.accountId, AFK_AWS_ROLE: aws.role };
}

/** The command lines of the platforms named, in their order: `az`, `gh`, `aws` (AFK-10227). */
export function commandLinesOf(platforms: readonly string[], providers: readonly DeviceCodeProvider[] = DEVICE_CODE_PROVIDERS): string[] {
  return platforms.flatMap((name) => providers.find((p) => p.name === name)?.cli ?? []);
}

/** The stand-in identity provider's name, as a seeded click op names it. */
export const STAND_IN_PROVIDER = "Stand-in";

/**
 * The stand-in's device page, where a person enters a run's code, on the
 * copy's own origin: under the stand-in platform's own `/stand-in/`, written
 * out here so the platforms' list can read this one's rows without a cycle.
 */
export const STAND_IN_DEVICE_PAGE = "/stand-in/device";

/** The stand-in's public client, as its command signs in. */
export const STAND_IN_CLIENT = "afk-stand-in";

/** A copy's stand-in identity provider, served at its own origin. */
export function standInProvider(origin: string): DeviceCodeProvider {
  const base = origin.replace(/\/+$/, "");
  return {
    name: STAND_IN_PROVIDER,
    cli: "stand-in",
    image: "node",
    verification: [`${base}${STAND_IN_DEVICE_PAGE}`],
    client: STAND_IN_CLIENT,
    hosts: [new URL(base).hostname.toLowerCase()],
    scope: "the stand-in's settings alone",
    signIn: "node /afk-run/stand-in.mjs login",
    account: "node /afk-run/stand-in.mjs account",
    signOut: "node /afk-run/stand-in.mjs logout",
    code: /enter the code ([A-Z0-9]{4}-[A-Z0-9]{4})\b/,
  };
}

/** The stand-in's code-back sign-in's name (AFK-11666), as a seeded click op names it. */
export const STAND_IN_CODE_BACK_PROVIDER = "Stand-in code back";

/** The stand-in's pages for a code-back sign-in: where the person allows it, and where it hands the code back. */
export const STAND_IN_AUTHORIZE_PAGE = "/stand-in/authorize";
export const STAND_IN_AUTHCODE_PAGE = "/stand-in/authcode";

/**
 * A copy's stand-in identity provider signing a run in the way Google does
 * (AFK-11666): the run prints a link to the stand-in's authorize page, the
 * signed-in person allows it and is shown a code, and the run takes that
 * code back from the pane and swaps it, with its PKCE verifier, for a token.
 */
export function standInCodeBackProvider(origin: string): DeviceCodeProvider {
  const base = origin.replace(/\/+$/, "");
  return {
    ...standInProvider(origin),
    name: STAND_IN_CODE_BACK_PROVIDER,
    verification: [`${base}${STAND_IN_AUTHORIZE_PAGE}`],
    signIn: "afk_code | node /afk-run/stand-in.mjs login-code",
    code: /$^/,
    codeBack: { query: { client_id: STAND_IN_CLIENT, redirect_uri: `${base}${STAND_IN_AUTHCODE_PAGE}` }, asks: /Go to the following link in your browser/ },
  };
}

/**
 * Whether this afk is a copy, which serves click ops' stand-ins: the
 * stand-in platform and this stand-in identity provider. A pinned copy says
 * so with `AFK_TIER=1`, and a full copy with `AFK_STAND_INS=1`, the hub
 * chart's `standIns`, which the chart refuses on a real board (AFK-10899).
 */
export function servesStandIn(env: Record<string, string | undefined> = process.env): boolean {
  return env.AFK_TIER === "1" || env.AFK_STAND_INS === "1";
}

/** The providers a click op may name here: the real ones, and on a copy its stand-in at `origin`. */
export function deviceProvidersHere(origin: string | null, env: Record<string, string | undefined> = process.env): DeviceCodeProvider[] {
  return servesStandIn(env) && origin ? [...DEVICE_CODE_PROVIDERS, standInProvider(origin), standInCodeBackProvider(origin)] : [...DEVICE_CODE_PROVIDERS];
}

/** The provider a click op names, matched without case, or null. */
export function deviceProviderNamed(name: string, providers: readonly DeviceCodeProvider[]): DeviceCodeProvider | null {
  const want = name.trim().toLowerCase();
  return providers.find((p) => p.name.toLowerCase() === want) ?? null;
}

/**
 * The page a link names, as afk may show it, or null where it names none of
 * the provider's verification pages: its origin and path matched whole, with
 * no credentials, its query left off, and its fragment too but where the
 * page itself is at one. A code-back sign-in's link (AFK-11666) is shown
 * whole, query included but no fragment, and only where it carries each of
 * the parameters its provider fixes, exactly, each once.
 */
export function trustedDeviceLink(link: string, provider: Pick<DeviceCodeProvider, "verification" | "codeBack">): string | null {
  const url = plainUrl(link);
  if (!url) return null;
  const page = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  if (provider.codeBack) return codeBackLink(url, page, provider.verification, provider.codeBack.query);
  if (provider.verification.includes(page)) return page;
  // A page that lives at a fragment, as an AWS start URL's device page does (AFK-10227), matched with it.
  const framed = `${page}${url.hash}`;
  return url.hash && provider.verification.includes(framed) ? framed : null;
}

/** A link as a URL, or null where it isn't one or carries credentials. */
function plainUrl(link: string): URL | null {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  return url.username || url.password ? null : url;
}

/** A code-back sign-in's link (AFK-11666), whole with its query, where its page is a verification page and each fixed parameter appears once, as fixed. */
function codeBackLink(url: URL, page: string, verification: readonly string[], query: Readonly<Record<string, string>>): string | null {
  if (!verification.includes(page)) return null;
  const fixed = Object.entries(query).every(([k, v]) => onceAs(url.searchParams, k, v));
  return fixed ? `${page}${url.search}` : null;
}

/** Whether a query carries a parameter exactly once, as the value given. */
function onceAs(params: URLSearchParams, key: string, value: string): boolean {
  return params.getAll(key).length === 1 && params.get(key) === value;
}

/** Links in what a run printed, each without the punctuation that ends a sentence around it. */
function linksIn(text: string): string[] {
  return [...text.matchAll(/https?:\/\/[^\s"'<>]+/g)].map((m) => m[0].replace(/[.,;:)\]]+$/, ""));
}

/** What afk's entrypoint says of a run, one marker a line, beside what the sign-in itself prints. */
export const RUN_MARK = "afk-run:";

/**
 * What the entrypoint puts before every line the script prints (AFK-10227),
 * so no line of a script's reads as one of afk's markers or as the
 * sign-in's code and link.
 */
export const OUT_MARK = "afk-out| ";

/** The most of a script's output afk keeps on its run, in characters: the last of it (the Security standard's *Click ops*, AFK-11668). */
export const RUN_OUTPUT_CHARS = 32 * 1024;

/**
 * The lines the script printed, in what a run printed, each with afk's
 * prefix taken off: the only lines of a run afk keeps, and the lines a
 * Terraform run's own markers come in on (AFK-10226).
 */
export function scriptLines(output: string): string[] {
  return output
    .split(/\r?\n/)
    .filter((l) => l.startsWith(OUT_MARK))
    .map((l) => l.slice(OUT_MARK.length));
}

/** A script's output as afk may keep it, before redaction: its lines, the last `RUN_OUTPUT_CHARS` of them, from a whole line; null where it printed none. */
export function scriptOutput(output: string): string | null {
  const lines = scriptLines(output);
  if (lines.length === 0) return null;
  const text = lines.join("\n");
  if (text.length <= RUN_OUTPUT_CHARS) return text;
  const tail = text.slice(-RUN_OUTPUT_CHARS);
  const cut = tail.indexOf("\n");
  return cut === -1 ? tail : tail.slice(cut + 1);
}

/** Where a run has got to, as afk reads it from the run's output. */
export interface RunReading {
  /** The code and the link afk may show, once the sign-in printed both; a code-back sign-in's link alone, its code null (AFK-11666). */
  shown: { code: string | null; link: string } | null;
  /** The sign-in printed a code, or asked for one back, with no link afk may show: nothing is shown, and the run is refused. */
  untrusted: boolean;
  signedIn: boolean;
  /** The account the entrypoint read once signed in. */
  account: string | null;
  wrongAccount: boolean;
  /** The sign-in ended without signing in. */
  signInFailed: boolean;
  /** Why the platform refused the sign-in, where afk knows the words for it. */
  refusal: "security-defaults" | "conditional-access" | null;
  exit: number | null;
}

/**
 * Read a run's output (the tail the cell sends): the markers afk's
 * entrypoint prints, and the code and the link the sign-in printed before it
 * signed in. Only what comes before `signed-in` is read for a code.
 */
export function readRun(output: string, provider: DeviceCodeProvider): RunReading {
  // A script's own lines are never read for a marker, a code or a link (AFK-10227).
  const lines = output.split(/\r?\n/).filter((l) => !l.startsWith(OUT_MARK));
  const marks = lines.filter((l) => l.startsWith(RUN_MARK)).map((l) => l.slice(RUN_MARK.length).trim());
  const signedInAt = lines.findIndex((l) => l.trim() === `${RUN_MARK} signed-in`);
  const before = (signedInAt === -1 ? lines : lines.slice(0, signedInAt)).filter((l) => !l.startsWith(RUN_MARK)).join("\n");
  const exitMark = marks.find((m) => /^exit \d+$/.test(m));
  return {
    ...signInShown(before, provider),
    signedIn: marks.includes("signed-in"),
    account: markedAccount(marks),
    wrongAccount: marks.includes("wrong-account"),
    signInFailed: marks.includes("sign-in-failed"),
    refusal: refusalIn(before),
    exit: exitMark ? Number(exitMark.slice(5)) : null,
  };
}

/** The first link in a sign-in's lines that afk may show, or null. */
function firstTrustedLink(text: string, provider: DeviceCodeProvider): string | null {
  for (const l of linksIn(text)) {
    const link = trustedDeviceLink(l, provider);
    if (link) return link;
  }
  return null;
}

/** What the sign-in's lines, before it signed in, let afk show, and whether they printed a code, or asked for one back, with no page afk may show. */
function signInShown(before: string, provider: DeviceCodeProvider): Pick<RunReading, "shown" | "untrusted"> {
  const link = firstTrustedLink(before, provider);
  if (provider.codeBack) return codeBackShown(before, link, provider.codeBack.asks);
  const code = provider.code.exec(before)?.[1] ?? null;
  return { shown: code && link ? { code, link } : null, untrusted: code !== null && link === null };
}

/**
 * A code-back sign-in shows its link alone, once it asks for the code
 * (AFK-11666). Its link comes on the lines after it asks, so a reading
 * taken between them waits rather than refuses.
 */
function codeBackShown(before: string, link: string | null, asksFor: RegExp): Pick<RunReading, "shown" | "untrusted"> {
  const asks = before.search(asksFor);
  if (asks === -1) return { shown: null, untrusted: false };
  if (link) return { shown: { code: null, link }, untrusted: false };
  return { shown: null, untrusted: linksIn(before.slice(asks)).length > 0 };
}

/** The account the entrypoint read once signed in, from its `account` marker. */
function markedAccount(marks: readonly string[]): string | null {
  const mark = marks.find((m) => m.startsWith("account "));
  return mark ? mark.slice("account ".length).trim().slice(0, 200) || null : null;
}

/** Why Entra refused the sign-in, where its lines name a code afk has words for. */
function refusalIn(before: string): RunReading["refusal"] {
  if (/AADSTS530035\b/.test(before)) return "security-defaults";
  return /AADSTS53003\b/.test(before) ? "conditional-access" : null;
}

/**
 * A run's reading so far, what an earlier one read kept: the sign-in's
 * lines come first, so a script that prints more than the tail the cell
 * sends pushes them out of a later reading (AFK-10227). The exit is the
 * later reading's own wherever it has one.
 */
export function laterReading(before: RunReading | null, now: RunReading): RunReading {
  if (!before) return now;
  return {
    shown: now.shown ?? before.shown,
    untrusted: now.untrusted || before.untrusted,
    signedIn: now.signedIn || before.signedIn,
    account: now.account ?? before.account,
    wrongAccount: now.wrongAccount || before.wrongAccount,
    signInFailed: now.signInFailed || before.signInFailed,
    refusal: now.refusal ?? before.refusal,
    exit: now.exit ?? before.exit,
  };
}

/** A platform's refusal of the sign-in, in words a person can act on (the ops manager, 25 Nov 2026). */
export function refusalWords(refusal: NonNullable<RunReading["refusal"]>): string {
  return refusal === "security-defaults"
    ? "Your Entra tenant's security defaults block sign-in by device code, as every tenant made since 1 July 2026 does. A Global Administrator can turn security defaults off, or allow it with Conditional Access; until then, do it yourself."
    : "A Conditional Access policy in your Entra tenant blocks this sign-in by device code. A Conditional Access administrator can allow it for this account; until then, do it yourself.";
}

/**
 * Where a code-back run's pod reads the code the approver pasted (AFK-11666,
 * AFK-11904): the Secret made for that run alone, mounted read-only in its
 * run container, empty until the cell agent writes the code into it.
 */
export const RUN_CODE_DIR = "/afk-code";

/** The file in it the code is written to, and the Secret's key. */
export const RUN_CODE_KEY = "code";

/**
 * A code a person may paste for a code-back run: Google's authorization
 * code (`4/0A…`, letters, digits, `/`, `_` and `-`), or the stand-in's of
 * the same shape. Anything else is refused before it leaves the hub, and
 * redaction knows the shape (`google-auth-code` in afk's redaction rules).
 */
export const RUN_CODE = /^4\/[0-9A-Za-z_-]{20,400}$/;

/** How long a code-back run waits for its code, in seconds: as long as a device code lives. */
export const RUN_CODE_WAIT_S = 15 * 60;

/**
 * What a code-back sign-in reads its code from (AFK-11666): the code once
 * the cell agent has written it, waited for a second at a time up to
 * `RUN_CODE_WAIT_S`, then a newline, as a person typing it would end it.
 * Past the wait it prints nothing, so the sign-in reads an end and fails.
 */
const AFK_CODE = `afk_code() { n=0; until [ -s ${RUN_CODE_DIR}/${RUN_CODE_KEY} ]; do n=$((n + 1)); if [ "$n" -gt ${RUN_CODE_WAIT_S} ]; then return 1; fi; sleep 1; done; cat ${RUN_CODE_DIR}/${RUN_CODE_KEY}; echo; }`;

/**
 * afk's fixed entrypoint (criteria 2, 5 and 8), which the cell runs once
 * the gateway's CA is in place: the provider's sign-in, the account it signed in as, compared without case
 * with the approved one in `AFK_ACCOUNT` before anything else runs, then the
 * script, each line it prints prefixed with `OUT_MARK` (AFK-10227), then
 * the sign-out. The sign-in's own output goes to the log, its standard
 * output dropped, so afk reads the code and the link from what it says to a
 * person; nothing of afk's here prints a token.
 */
export function runEntrypoint(provider: DeviceCodeProvider): string {
  return [
    "set -u",
    `say() { printf '${RUN_MARK} %s\\n' "$*" >&2; }`,
    ...(provider.codeBack ? [AFK_CODE] : []),
    'cd "$HOME"',
    `if ! { ${provider.signIn}; } > /dev/null; then say sign-in-failed; exit 2; fi`,
    "say signed-in",
    `found=$({ ${provider.account}; } 2> /dev/null | head -n 1 | tr -d '\\r')`,
    'say "account $found"',
    `if [ "$(printf '%s' "$found" | tr '[:upper:]' '[:lower:]')" != "$(printf '%s' "$AFK_ACCOUNT" | tr '[:upper:]' '[:lower:]')" ]; then say wrong-account; { ${provider.signOut}; } > /dev/null 2>&1; exit 3; fi`,
    "say script",
    // Every line the script prints, prefixed and ended, so even a last line with no newline can't run into a marker; its exit status kept in memory past the pipe (AFK-10227).
    `{ /afk-run/script 2>&1; echo $? > /tmp/afk-exit; } | awk '{ print "${OUT_MARK}" $0; fflush() }' >&2`,
    "code=$(cat /tmp/afk-exit 2> /dev/null || echo 1)",
    'say "exit $code"',
    `{ ${provider.signOut}; } > /dev/null 2>&1`,
    "exit 0",
    "",
  ].join("\n");
}

/**
 * The stand-in's command line (`node stand-in.mjs login|login-code|account|logout`),
 * which a run on a copy signs in with: the device flow, or the code-back
 * flow Google's sign-in takes (AFK-11666), against the copy's stand-in at
 * `AFK_STAND_IN`, its token kept in `$HOME/.stand-in`, as a
 * platform's command line keeps its own. It prints what a platform's does:
 * the page and the code, never the token.
 */
export const STAND_IN_CLI = String.raw`
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
const base = (process.env.AFK_STAND_IN || "").replace(/\/+$/, "");
const dir = (process.env.HOME || "/tmp") + "/.stand-in";
const file = dir + "/token";
const post = (path, body) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cmd = process.argv[2];
if (cmd === "login") {
  const r = await post("/stand-in/device-authorization", { client_id: "${STAND_IN_CLIENT}" });
  if (!r.ok) { console.error("the stand-in refused the sign-in: " + r.status); process.exit(1); }
  const d = await r.json();
  console.error("To sign in, open " + d.verification_uri + " and enter the code " + d.user_code + " to authenticate.");
  const until = Date.now() + d.expires_in * 1000;
  while (Date.now() < until) {
    await sleep(d.interval * 1000);
    const t = await post("/stand-in/token", { client_id: "${STAND_IN_CLIENT}", device_code: d.device_code, grant_type: "urn:ietf:params:oauth:grant-type:device_code" });
    const said = await t.json().catch(() => ({}));
    if (t.ok && said.access_token) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(file, said.access_token, { mode: 0o600 });
      console.error("Signed in.");
      process.exit(0);
    }
    if (said.error !== "authorization_pending") { console.error("the sign-in ended: " + (said.error || t.status)); process.exit(1); }
  }
  console.error("the code expired");
  process.exit(1);
} else if (cmd === "login-code") {
  // A code-back sign-in (AFK-11666), as gcloud's: a link to the stand-in's authorize page, then the code its page shows, read from stdin, swapped with this run's PKCE verifier for a token.
  const { createHash, randomBytes } = await import("node:crypto");
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const r = await post("/stand-in/device-authorization", { client_id: "${STAND_IN_CLIENT}", response_type: "code", code_challenge: challenge, code_challenge_method: "S256" });
  if (!r.ok) { console.error("the stand-in refused the sign-in: " + r.status); process.exit(1); }
  const d = await r.json();
  console.error("Go to the following link in your browser, and complete the sign-in prompts:\n\n    " + d.authorization_uri + "\n\nOnce finished, enter the verification code provided in your browser:");
  const code = await new Promise((done) => {
    let got = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => { got += c; if (got.includes("\n")) done(got.split("\n")[0].trim()); });
    process.stdin.on("end", () => done(got.trim()));
  });
  if (!code) { console.error("no code came back"); process.exit(1); }
  const t = await post("/stand-in/token", { client_id: "${STAND_IN_CLIENT}", grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: d.redirect_uri });
  const said = await t.json().catch(() => ({}));
  if (!t.ok || !said.access_token) { console.error("the sign-in ended: " + (said.error || t.status)); process.exit(1); }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(file, said.access_token, { mode: 0o600 });
  console.error("Signed in.");
  process.exit(0);
} else if (cmd === "account") {
  const r = await fetch(base + "/stand-in/user", { headers: { authorization: "Bearer " + readFileSync(file, "utf8").trim() } });
  if (!r.ok) process.exit(1);
  console.log((await r.json()).login);
} else if (cmd === "token") {
  process.stdout.write(readFileSync(file, "utf8").trim());
} else if (cmd === "logout") {
  rmSync(dir, { recursive: true, force: true });
}
`;

/** The longest script a run takes: a run is one act, not a program. */
export const RUN_SCRIPT_BYTES = 64 * 1024;

/** How long a run's pod may live, the sign-in's wait included: an hour at most (criterion 7). */
export const RUN_DEADLINE_S = 3600;

/**
 * Why a device-code click op's own hosts are refused (criterion 7, the
 * Security standard's *Click ops › A device-code run*: its egress is the
 * platform's hosts alone): any it names that isn't one of its provider's.
 * Null where each is.
 */
export function ownHostRefusal(provider: Pick<DeviceCodeProvider, "name" | "hosts" | "serviceHost" | "serviceWords">, own: readonly string[]): string | null {
  const theirs = new Set(provider.hosts);
  const outside = own.map((h) => h.toLowerCase()).filter((h) => !theirs.has(h) && !provider.serviceHost?.test(h));
  if (outside.length === 0) return null;
  const services = provider.serviceHost ? ` and its service endpoints, ${provider.serviceWords ?? "<service>.amazonaws.com or <service>.<region>.amazonaws.com with no further label"}` : "";
  return `a run signed in to ${provider.name} reaches ${provider.name}'s hosts alone (${provider.hosts.join(", ")}${services}), not ${outside.join(", ")}`;
}

/** The hosts a run reaches: its provider's, then each service host the click op adds (AFK-10227). */
export function runHostsOf(provider: Pick<DeviceCodeProvider, "hosts">, own: readonly string[]): string[] {
  return [...new Set([...provider.hosts, ...own.map((h) => h.toLowerCase())])];
}

/**
 * The provider a device-code click op signs in with, among `providers`:
 * AWS's worked out from the click op's own sign-in (AFK-10227); or why
 * none.
 */
export function providerFor(signIn: { provider?: string; aws?: AwsSso }, providers: readonly DeviceCodeProvider[]): DeviceCodeProvider | { refused: string } {
  const provider = deviceProviderNamed(signIn.provider ?? "", providers);
  if (!provider) return { refused: `afk keeps no device-code sign-in called ${signIn.provider ?? ""}: ${providers.filter((p) => !p.off).map((p) => p.name).join(", ")}` };
  if (provider.off) return { refused: `a run can't sign in to ${provider.name} yet: ${provider.off}` };
  if (provider.name !== "AWS") return signIn.aws ? { refused: `aws goes only with an AWS run, not ${provider.name}'s` } : provider;
  const refused = awsSsoRefusal(signIn.aws);
  return refused ? { refused } : awsProvider(signIn.aws!);
}

/**
 * What a device-code click op's pane names before Approve (criterion 4),
 * worked out on either side from the click op alone: the page its sign-in
 * opens, without its scheme, and every host its run reaches, its
 * provider's. A copy's stand-in is at the click op's own first host.
 */
export function runReach(clickOp: { platform: string; hosts: readonly string[]; signIn: { kind: string; provider?: string; aws?: AwsSso } }): { signsInAt: string | null; reaches: string[] } {
  const { provider, standIn } = reachProvider(clickOp);
  const page = provider?.verification[0] ?? null;
  const reaches = provider ? (standIn ? [...provider.hosts] : runHostsOf(provider, clickOp.hosts)) : [];
  return { signsInAt: page ? page.replace(/^https?:\/\//, "") : null, reaches };
}

/** The provider a pane names for a device-code click op: a copy's stand-in at its first host, its AWS row, or the row by name. */
function reachProvider(clickOp: { hosts: readonly string[]; signIn: { kind: string; provider?: string; aws?: AwsSso } }): { provider: DeviceCodeProvider | null; standIn: boolean } {
  const name = clickOp.signIn.provider ?? "";
  const codeBack = name.toLowerCase() === STAND_IN_CODE_BACK_PROVIDER.toLowerCase();
  const standIn = (codeBack || name.toLowerCase() === STAND_IN_PROVIDER.toLowerCase()) && Boolean(clickOp.hosts[0]);
  const found = standIn ? (codeBack ? standInCodeBackProvider : standInProvider)(`https://${clickOp.hosts[0]}`) : providerFor(clickOp.signIn, DEVICE_CODE_PROVIDERS);
  return { provider: "refused" in found ? deviceProviderNamed(name, DEVICE_CODE_PROVIDERS) : found, standIn };
}
