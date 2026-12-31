/**
 * Secrets taken out of transcripts (AFK-994, the plan's T15).
 *
 * Two kinds of rule, applied in two places:
 *
 * - **Exact matches** against secrets afk issued: whatever the runner holds
 *   (its afk token, its OpenBao token, its Claude credential, the credential
 *   files it was handed) and, on a read, whatever the server already reads
 *   (`redaction-rules.ts`).
 * - **Patterns** for the rest, after gitleaks' rules: cloud and SaaS keys,
 *   private key blocks, passwords in connection strings, JWTs.
 * - **Key shapes** a declared click-op platform names (AFK-11820, at the
 *   end), which only its driver's answers pass beside the patterns.
 *
 * The runner applies both to each event before it leaves the pod, and its
 * exact matches to everything else it sends (`runner/runner.mts`). Every read
 * of history applies the rules as they are now (`query_history`, the stream
 * route, `fold-cache.ts`), so a rule added later reaches old history at its
 * next read and nothing stored is rewritten. `version` names the rules, so a
 * fold made under older ones is made again.
 *
 * Encoded bytes are left whole (AFK-12822): the `data` of a base64 source,
 * as the API takes a picture or a document, the same in the shape Kiro's
 * store keeps, and a packed Kiro file's `base64`. Patterns are written for
 * text, and a match inside encoded bytes is only chance, which would cut
 * the data and break every later call that sends it; a secret a picture
 * shows is in its pixels, where no pattern reads it. Every other string
 * beside them is redacted as ever.
 *
 * Run by the runner under node's type stripping, so only erasable TypeScript
 * here, and imports carry their `.ts`.
 */
import { createHash } from "node:crypto";
import { placeholder, PLACEHOLDER_OPEN } from "./redaction-mark.ts";
import { KEY_CHARS, keyShapesProblem, type KeyShape } from "./domain/click-op-platforms.ts";

export interface PatternRule {
  id: string;
  re: RegExp;
  /**
   * Literals one of which every match holds, in any case where `re` ignores
   * case, so a string holding none of a set's is passed over with one test
   * (`mightMatch`, AFK-15279). A rule that names none runs on every string.
   */
  needs?: readonly string[];
  /** What it reads as: fixed, or from the match (a Stripe key's mode). */
  label: string | ((match: string) => string);
  /** The capture group that is the secret, where the match carries context around it. */
  group?: number;
  /** False for a block, whose last characters are its armour, not its own. */
  tail?: boolean;
  /**
   * For a secret that is encoded (a Basic credential): what it reads as, and
   * the value whose last four it shows, or null where it is no secret after all.
   */
  read?: (secret: string) => { label: string; tailOf: string } | null;
}

/** A gateway token's prefix, either version (`gateway/token.ts`, AFK-1000). */
const GATEWAY_TOKEN = /^afkgw[12]\./;

/**
 * A Basic credential, `user:password` in base64 (AFK-5717): as a gateway
 * token where the password is one, so it reads as that token does in the
 * proxy URL beside it, and as a credential otherwise. A value that does not
 * decode to `user:password` is a word ("basic authentication"), and stays.
 */
function readBasic(secret: string): { label: string; tailOf: string } | null {
  const text = Buffer.from(secret, "base64").toString("utf8");
  const colon = text.indexOf(":");
  if (colon < 0 || !/^[\x20-\x7e]+$/.test(text)) return null;
  const password = text.slice(colon + 1);
  return GATEWAY_TOKEN.test(password) ? { label: "afk gateway token", tailOf: password } : { label: "basic auth credential", tailOf: secret };
}

/**
 * The pattern rules, after gitleaks' default set. Every regex is global. A rule whose prefix is distinctive also matches
 * after a percent-encoded byte (AFK-9745, AFK-9843), as a telemetry header writes `authorization=Bearer%20<token>` or a
 * query string `?key=%22sk-ant-…`: no word boundary sits between `%20`'s 0 and the key's first letter. A short or
 * common prefix (AKIA, AIza, SG., ao[ar]) keeps the bare `\b`, since encoded prose could carry it.
 */
export const PATTERNS: PatternRule[] = [
  { id: "private-key", needs: ["-----BEGIN"], re: /-----BEGIN[ A-Z0-9]*PRIVATE KEY( BLOCK)?-----[\s\S]*?(?:-----END[ A-Z0-9]*PRIVATE KEY( BLOCK)?-----|$)/g, label: "private key", tail: false },
  { id: "aws-access-key", needs: ["A3T", "AKIA", "ASIA", "ABIA", "ACCA"], re: /\b(?:A3T[A-Z0-9]|AKIA|ASIA|ABIA|ACCA)[A-Z2-7]{16}\b/g, label: "AWS access key" },
  {
    id: "aws-secret-key",
    needs: ["aws"],
    re: /(aws.{0,20}?(?:secret|key).{0,20}?['"=:\s]{1,4})([A-Za-z0-9/+]{40})(?![A-Za-z0-9/+])/gi,
    label: "AWS secret key",
    group: 2,
  },
  { id: "github-token", needs: ["ghp_", "gho_", "ghu_", "ghs_", "ghr_"], re: /(?:\b|(?<=%[0-9A-Fa-f]{2}))gh[pousr]_[A-Za-z0-9]{36,255}\b/g, label: "GitHub token" },
  { id: "github-pat", needs: ["github_pat_"], re: /(?:\b|(?<=%[0-9A-Fa-f]{2}))github_pat_[A-Za-z0-9_]{60,255}\b/g, label: "GitHub token" },
  { id: "gitlab-token", needs: ["glpat-"], re: /(?:\b|(?<=%[0-9A-Fa-f]{2}))glpat-[A-Za-z0-9_-]{20,}\b/g, label: "GitLab token" },
  {
    id: "stripe-key",
    needs: ["sk_live_", "sk_test_", "rk_live_", "rk_test_"],
    re: /(?:\b|(?<=%[0-9A-Fa-f]{2}))(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,247}\b/g,
    label: (m) => `stripe ${m.startsWith("rk_") ? "restricted" : m.includes("_live_") ? "live" : "test"} key`,
  },
  { id: "stripe-webhook-secret", needs: ["whsec_"], re: /(?:\b|(?<=%[0-9A-Fa-f]{2}))whsec_[A-Za-z0-9+/]{24,}={0,2}/g, label: "stripe webhook secret" },
  { id: "slack-token", needs: ["xox"], re: /(?:\b|(?<=%[0-9A-Fa-f]{2}))xox[abeoprs]-[A-Za-z0-9-]{10,250}\b/g, label: "Slack token" },
  { id: "slack-webhook", needs: ["https://hooks.slack.com/"], re: /https:\/\/hooks\.slack\.com\/(?:services|workflows)\/[A-Za-z0-9+/]{40,}/g, label: "Slack webhook" },
  { id: "anthropic-key", needs: ["sk-ant-"], re: /(?:\b|(?<=%[0-9A-Fa-f]{2}))sk-ant-[a-z]{2,6}\d{2}-[A-Za-z0-9_-]{20,}/g, label: "Anthropic key" },
  { id: "openai-key", needs: ["T3BlbkFJ"], re: /(?:\b|(?<=%[0-9A-Fa-f]{2}))sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}T3BlbkFJ[A-Za-z0-9_-]{20,}/g, label: "OpenAI key" },
  { id: "google-api-key", needs: ["AIza"], re: /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g, label: "Google API key" },
  // Google's OAuth values (AFK-11666, AFK-11904): the authorization code its sign-in page hands back (`4/0…`), which a
  // person pastes for a click op's run, an access token (`ya29.…`) and a refresh token (`1//0…`).
  { id: "google-auth-code", needs: ["4/0"], re: /(?:(?<![A-Za-z0-9_/-])|(?<=%[0-9A-Fa-f]{2}))4\/0[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g, label: "Google sign-in code" },
  { id: "google-oauth-token", needs: ["ya29.", "1//0"], re: /(?:\b|(?<=%[0-9A-Fa-f]{2}))(?:ya29\.|1\/\/0)[A-Za-z0-9_-]{20,}/g, label: (m) => (m.startsWith("ya29") ? "Google access token" : "Google refresh token") },
  { id: "npm-token", needs: ["npm_"], re: /(?:\b|(?<=%[0-9A-Fa-f]{2}))npm_[A-Za-z0-9]{36}\b/g, label: "npm token" },
  { id: "npmrc-auth", needs: ["_auth"], re: /(_auth(?:Token)?\s*=\s*)([^\s"'\\]{8,})/g, label: "npm token", group: 2 },
  { id: "sendgrid-key", needs: ["SG."], re: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/g, label: "SendGrid key" },
  // Vercel's prefixed tokens (AFK-6275): an integration's (vci_), a person's (vcp_), an app's access and refresh tokens (vca_, vcr_) and an API key (vck_).
  { id: "vercel-token", needs: ["vci_", "vcp_", "vca_", "vck_", "vcr_"], re: /(?:\b|(?<=%[0-9A-Fa-f]{2}))vc[ipakr]_[A-Za-z0-9]{24,}\b/g, label: "Vercel token" },
  // A Kiro seat's API key (AFK-6738): kiro-cli sends it as `Authorization: Bearer ksk_…` on every call.
  { id: "kiro-key", needs: ["ksk_"], re: /(?:\b|(?<=%[0-9A-Fa-f]{2}))ksk_[A-Za-z0-9_-]{20,}/g, label: "Kiro key" },
  // A Kiro sign-in's tokens from IAM Identity Center (AFK-8027, the Security lead's term 4.4): the hour's access token
  // (`aoa…`) and the refresh token (`aor…`), each base64 and often a `:`-joined signature. Its client secret is a JWT.
  {
    id: "identity-center-token",
    needs: ["aoa", "aor"],
    re: /\bao[ar][A-Za-z0-9+/=_-]{32,}(?::[A-Za-z0-9+/=_-]{16,})?/g,
    label: (m) => (m.startsWith("aor") ? "Identity Center refresh token" : "Identity Center access token"),
  },
  { id: "vault-token", needs: ["hvs.", "hvb."], re: /(?:\b|(?<=%[0-9A-Fa-f]{2}))hv[sb]\.[A-Za-z0-9_-]{24,}/g, label: "OpenBao token" },
  { id: "afk-gateway-token", needs: ["afkgw"], re: /(?:\b|(?<=%[0-9A-Fa-f]{2}))afkgw[12]\.[A-Za-z0-9_.-]{16,}\.[0-9a-f]{32,}\b/g, label: "afk gateway token" },
  // A fenced build's step credential at the cell agent's step forwarder (AFK-10183), which a RUN step that prints its env shows.
  { id: "afk-step-credential", needs: ["afkst1."], re: /(?:\b|(?<=%[0-9A-Fa-f]{2}))afkst1\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, label: "afk step credential" },
  { id: "azure-storage-key", needs: ["AccountKey="], re: /(AccountKey=)([A-Za-z0-9+/]{86}==)/g, label: "Azure storage key", group: 2 },
  // An Entra app's client secret, as the Azure portal shows it once (AFK-10225): three characters, a digit, then `Q~`, after gitleaks.
  { id: "azure-client-secret", needs: ["Q~"], re: /(?:(?<![A-Za-z0-9_~.-])|(?<=%[0-9A-Fa-f]{2}))[A-Za-z0-9_~.]{3}\dQ~[A-Za-z0-9_~.-]{31,34}(?![A-Za-z0-9_~.-])/g, label: "Azure client secret" },
  {
    id: "url-password",
    needs: ["://"],
    re: /(\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:@/"'`<>]{1,100}:)([^\s@/"'`<>]{3,200})(@[^\s"'`<>]+)/gi,
    label: "password",
    group: 2,
  },
  { id: "jwt", needs: ["eyJ"], re: /(?:\b|(?<=%[0-9A-Fa-f]{2}))eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, label: "JWT" },
  // The Authorization header's prefix, shared by basic-auth and authorization-bearer, puts a quote or backslash between
  // any two runs of whitespace (AFK-7998): two runs either side of an optional quote backtracked quadratically on a long
  // run of spaces, and capping them would miss pretty-printed JSON, whose value sits on the next line.
  {
    id: "basic-auth",
    needs: ["authorization"],
    re: /(\b(?:proxy-)?authorization\\?["']?\s*[:=]\s*(?:(?:\\["']?|["'])\s*)?basic\s+)([A-Za-z0-9+/]{8,}={0,2})(?![A-Za-z0-9+/=])/gi,
    label: "basic auth credential",
    group: 2,
    read: readBasic,
  },
  // A bearer behind its header, as a git config's extraHeader or curl's -H writes it (AFK-6871): taken from 8 characters,
  // shorter than a bare bearer, where the header says it is one. A placeholder ($TOKEN, ${…}, <token>) stays.
  {
    id: "authorization-bearer",
    needs: ["authorization"],
    re: /(\b(?:proxy-)?authorization\\?["']?\s*[:=]\s*(?:(?:\\["']?|["'])\s*)?bearer\s+)((?![$<{[%])[^\s"'`\\]{8,})/gi,
    label: "bearer token",
    group: 2,
  },
  { id: "bearer", needs: ["Bearer", "bearer"], re: /(\b[Bb]earer\s+)([A-Za-z0-9._~+/-]{24,}=*)/g, label: "bearer token", group: 2 },
];

/** One secret afk issued, and what it reads as once it is out. */
export type ExactSecret = [secret: string, label: string];

export interface Rules {
  /** Names these rules: patterns and exact secrets both, the secrets only by their hashes. */
  version: string;
  patterns: PatternRule[];
  exact: Map<string, string>;
  /** One alternation of every exact secret, longest first; null with none. */
  matcher: RegExp | null;
  /** Whether a string holds anything one of `patterns` needs; null where one of them names nothing it needs, so every string is read. */
  might: RegExp | null;
}

/** `literal` as an expression's source, each letter in either case where `anyCase`. */
function literalSource(literal: string, anyCase: boolean): string {
  const source = escape(literal);
  return anyCase ? source.replace(/[a-z]/gi, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`) : source;
}

/**
 * One expression that finds any literal the patterns need (AFK-15279), or
 * null where one of them names none. Most strings in a transcript hold none
 * (71 of a seeded exploration's 71,289 did), and running each pattern over
 * each of them was most of what a cold fold cost. Neither global nor
 * sticky, so a test of it keeps nothing for the next.
 */
function mightMatch(patterns: readonly PatternRule[]): RegExp | null {
  if (!patterns.every((p) => p.needs?.length)) return null;
  const sources = patterns.flatMap((p) => p.needs!.map((n) => literalSource(n, p.re.ignoreCase)));
  return sources.length > 0 ? new RegExp([...new Set(sources)].join("|")) : null;
}

/** The shortest value taken as a secret: below this, an exact match takes words out. */
const MIN_SECRET = 8;

/**
 * How the walks below treat encoded bytes, a part of the rules' version: a
 * fold made while patterns still read a picture's data is made again.
 */
const WALK = "encoded bytes whole (AFK-12822)";

/**
 * Whether `o[k]` is encoded bytes (AFK-12822): a base64 source's `data`
 * (`{ type: "base64", media_type, data }`), a picture or a blob as Kiro
 * keeps one (`{ type: "image", mimeType, data }`, `{ mimeType, blob }`), or
 * a packed Kiro file's `base64` (`kiro-store.ts`), and only where the value
 * is base64 throughout, so a string in that shape holding anything else is
 * redacted as ever.
 */
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
function encodedBytes(o: Record<string, unknown>, k: string): boolean {
  const v = o[k];
  return typeof v === "string" && holdsBytes(o, k) && BASE64.test(v);
}

/** Whether `o` is a shape whose `k` is encoded bytes, read before the value is, which may be long. */
function holdsBytes(o: Record<string, unknown>, k: string): boolean {
  if (k === "data") return o.type === "base64" || (o.type === "image" && typeof o.mimeType === "string");
  if (k === "blob") return typeof o.mimeType === "string";
  return k === "base64" && typeof o.kiro_file === "string";
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/**
 * Rules from exact secrets and patterns. Each secret is matched as it is and
 * as it reads inside a JSON string, since what the runner sends and a row
 * query_history cuts are JSON text, and both again as `escape` writes it,
 * since a profile names the matcher's frame by its source (AFK-7430).
 */
export function makeRules(exact: ExactSecret[], patterns: PatternRule[] = PATTERNS): Rules {
  const map = new Map<string, string>();
  for (const [secret, label] of exact) {
    const s = secret.trim();
    if (s.length < MIN_SECRET || s.includes(PLACEHOLDER_OPEN)) continue;
    // As it is, and as a regular expression's source writes it (AFK-7430): V8 names a compiled expression's frame by its source.
    for (const form of new Set([s, escape(s)])) {
      if (!map.has(form)) map.set(form, label);
      const escaped = JSON.stringify(form).slice(1, -1);
      if (escaped !== form && !map.has(escaped)) map.set(escaped, label);
    }
  }
  const keys = [...map.keys()].sort((a, b) => b.length - a.length);
  const matcher = keys.length > 0 ? new RegExp(keys.map(escape).join("|"), "g") : null;
  const version = sha(
    [WALK, ...patterns.map((p) => `${p.id}:${p.re.source}/${p.re.flags}:${p.group ?? 0}`), ...keys.map(sha).sort()].join("\n"),
  ).slice(0, 16);
  return { version, patterns, exact: map, matcher, might: mightMatch(patterns) };
}

/** Whether any of the patterns could match in `text`: true wherever one of them names nothing it needs. */
function mayMatch(text: string, rules: Rules): boolean {
  return !rules.might || rules.might.test(text);
}

/** One string with the rules applied, and how many secrets it gave up. */
export function redactText(text: string, rules: Rules, opts: { patterns?: boolean } = {}): { text: string; count: number } {
  if (text.length < MIN_SECRET) return { text, count: 0 };
  let count = 0;
  let out = text;
  if (rules.matcher) {
    out = out.replace(rules.matcher, (m) => {
      count++;
      return placeholder(rules.exact.get(m) ?? "secret", m);
    });
  }
  // Asked of the text the exact matches left, since a placeholder's own words can be what a pattern needs.
  if (opts.patterns !== false && mayMatch(out, rules)) {
    for (const rule of rules.patterns) {
      rule.re.lastIndex = 0;
      out = out.replace(rule.re, (...args: unknown[]) => {
        const match = args[0] as string;
        const secret = rule.group ? (args[rule.group] as string | undefined) : match;
        if (!secret || secret.includes(PLACEHOLDER_OPEN)) return match;
        const read = rule.read ? rule.read(secret) : { label: typeof rule.label === "string" ? rule.label : rule.label(secret), tailOf: secret };
        if (!read) return match;
        count++;
        const swap = placeholder(read.label, read.tailOf, rule.tail !== false);
        if (!rule.group) return swap;
        const before = (args.slice(1, rule.group) as (string | undefined)[]).map((g) => g ?? "").join("");
        return before + swap + match.slice(before.length + secret.length);
      });
    }
  }
  return { text: out, count };
}

/**
 * A JSON-shaped value with every string in it redacted: a new value where
 * anything changed, the same one where nothing did, so a caller can tell.
 */
export function redactValue<T>(value: T, rules: Rules, opts: { patterns?: boolean } = {}): { value: T; count: number } {
  let count = 0;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      const r = redactText(v, rules, opts);
      count += r.count;
      return r.text;
    }
    if (!v || typeof v !== "object") return v;
    if (Array.isArray(v)) {
      let changed = false;
      const out = v.map((x) => {
        const y = walk(x);
        if (y !== x) changed = true;
        return y;
      });
      return changed ? out : v;
    }
    return walkEntries(v as Record<string, unknown>, walk);
  };
  const out = walk(value) as T;
  return { value: out, count };
}

/** `o` with `walk` applied to each value but encoded bytes: a new object where anything changed, `o` where nothing did. */
function walkEntries(o: Record<string, unknown>, walk: (v: unknown) => unknown): Record<string, unknown> {
  let changed = false;
  const entries = Object.entries(o);
  for (const entry of entries) {
    const [k, x] = entry;
    const y = encodedBytes(o, k) ? x : walk(x);
    if (y === x) continue;
    changed = true;
    entry[1] = y;
  }
  return changed ? Object.fromEntries(entries) : o;
}

/**
 * The secrets in a credential file, for exact matching: the whole of it
 * where it is one value, and every long run of token characters with a
 * letter and a digit in it, which is what a key, a token or a certificate
 * line is and what prose and paths are not.
 */
export function secretsInFile(content: string): string[] {
  const out = new Set<string>();
  const whole = content.trim();
  if (whole.length >= MIN_SECRET && !/\s/.test(whole)) out.add(whole);
  for (const m of content.matchAll(/[A-Za-z0-9+/=_\-.~]{20,}/g)) {
    const run = m[0].replace(/^[-.=]+|[-.]+$/g, "");
    if (run.length < 20 || !/[A-Za-z]/.test(run) || !/\d/.test(run) || run.startsWith("/")) continue;
    // A host name (a cluster's server) is not a secret, however long.
    if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(run)) continue;
    out.add(run);
  }
  return [...out];
}

/**
 * The CLI's own session log (its JSONL) with the rules applied (AFK-1064):
 * each line parsed and its strings redacted, so every line stays valid JSON,
 * and a line nothing matched kept byte for byte. A line that is not JSON (a
 * last line cut short as the CLI wrote it) is redacted as text.
 *
 * A revive resumes from it, so what the CLI and the API read it by is left
 * alone: the ids that chain its lines and pair each tool call with its
 * result, a thinking block's signature, and a redacted thinking block's
 * sealed data. A thinking
 * block that held a secret can't keep its signature once its text changes,
 * so it becomes a text block of the redacted thinking, which the API takes
 * in an earlier turn. Encoded bytes stay whole (AFK-12822, above): a cut in
 * a picture's data would fail every call the revive makes. A packed Kiro
 * file (`kiro-store.ts`) whose name ends `.jsonl` is walked line by line
 * the same way, so a picture in Kiro's store stays whole too.
 */
export function redactJsonl(text: string, rules: Rules): { text: string; count: number } {
  let count = 0;
  const lines = text.split("\n").map((line) => {
    if (line.length < MIN_SECRET) return line;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      const r = redactText(line, rules);
      count += r.count;
      return r.text;
    }
    const r = redactCliValue(parsed, rules);
    if (r.count === 0) return line;
    count += r.count;
    return JSON.stringify(r.value);
  });
  return { text: lines.join("\n"), count };
}

/** Keys whose values a resume reads the log by, never prose a secret was printed into. */
const CLI_KEYS_KEPT = new Set(["uuid", "parentUuid", "leafUuid", "logicalParentUuid", "sessionId", "requestId", "promptId", "id", "tool_use_id", "signature"]);

function redactCliValue(value: unknown, rules: Rules): { value: unknown; count: number } {
  let count = 0;
  const walk = (v: unknown): unknown => {
    if (!v || typeof v !== "object") {
      if (typeof v !== "string") return v;
      const r = redactText(v, rules);
      count += r.count;
      return r.text;
    }
    if (Array.isArray(v)) return v.map(walk);
    const o = v as Record<string, unknown>;
    const block = redactCliBlock(o, rules);
    if (block) {
      count += block.count;
      return block.value;
    }
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(o)) out[k] = CLI_KEYS_KEPT.has(k) || encodedBytes(o, k) ? x : walk(x);
    return out;
  };
  return { value: walk(value), count };
}

/**
 * A block of the CLI's log redacted as a whole, or null where its entries are
 * walked one by one: sealed thinking kept, thinking that held a secret made
 * text, and a packed Kiro `.jsonl` file walked line by line (AFK-12822).
 */
function redactCliBlock(o: Record<string, unknown>, rules: Rules): { value: unknown; count: number } | null {
  if (o.type === "redacted_thinking") return { value: o, count: 0 };
  const kiroJsonl = typeof o.text === "string" && String(o.kiro_file).endsWith(".jsonl");
  if (kiroJsonl) {
    const r = redactJsonl(o.text as string, rules);
    return { value: { ...o, text: r.text }, count: r.count };
  }
  if (o.type === "thinking" && typeof o.thinking === "string") {
    const r = redactText(o.thinking, rules);
    return { value: r.count === 0 ? o : { type: "text", text: r.text }, count: r.count };
  }
  return null;
}

/* ---------- a declared platform's key shapes (AFK-11820) ---------- */

/*
 * The shape of a key a declared click-op platform's pages show once
 * (AFK-11820, part 5 of AFK-11782's plan, decision 21): a literal prefix,
 * then a run of characters from a named set, of a length range, whose form
 * `domain/click-op-platforms.ts` holds. Never a free pattern, so no
 * declaration can make afk's redaction slow: each shape is
 * matched as a whole run, the run read once through a lookahead that never
 * backtracks, so matching stays linear in the text it reads. The driver's
 * redacting proxy (`playwright-inline.ts`) reads the shapes of the platform
 * it drives from its server's env (`KEY_SHAPES_ENV`) and applies them beside
 * afk's own patterns, so the first snapshot showing such a key reaches the
 * driver with a placeholder in its place.
 */

/** The env the driver's `playwright` server carries its platform's shapes in, as JSON: `{ label, shapes }`. */
export const KEY_SHAPES_ENV = "AFK_BROWSER_KEY_SHAPES";

/**
 * A shape as a pattern rule: its prefix with no key character before it,
 * then the whole run after it, taken by a lookahead (which never backtracks)
 * and consumed by its backreference, and refused where the run is shorter
 * than `min` or runs on past `max`. A prefix whose first character is in the
 * set needs no character before it outside the set but where the text starts.
 */
export function keyShapeRule(s: KeyShape, label: string, n: number): PatternRule {
  const set = KEY_CHARS[s.chars];
  const re = new RegExp(`(?<![${set}])${escape(s.prefix)}(?=([${set}]{${s.min},${s.max}}))\\1(?![${set}])`, "g");
  return { id: `declared-key-${n}`, re, label };
}

/** A platform's shapes as pattern rules, each reading as `<platform> key`. */
export function keyShapeRules(platform: string, shapes: readonly KeyShape[]): PatternRule[] {
  return shapes.map((s, i) => keyShapeRule(s, `${platform} key`, i));
}

/** What the driver's server env carries: the platform's name and its shapes. */
export function keyShapesEnv(platform: string, shapes: readonly KeyShape[]): string {
  return JSON.stringify({ label: platform, shapes });
}

/**
 * The rules a proxy's env names, or none where it names none. A value that
 * doesn't parse, or names a shape refused, throws: a driver whose shapes
 * can't be read must not start reading pages without them.
 */
export function keyShapesFromEnv(raw: string | undefined): PatternRule[] {
  if (!raw) return [];
  let read: { label?: unknown; shapes?: KeyShape[] };
  try {
    read = JSON.parse(raw) as typeof read;
  } catch {
    throw new Error(`${KEY_SHAPES_ENV} is not JSON, so afk can't read the key shapes it names`);
  }
  const why = keyShapesProblem(read.shapes ?? []);
  if (why || typeof read.label !== "string") throw new Error(`${KEY_SHAPES_ENV} names no shapes afk takes: ${why ?? "no platform"}`);
  return keyShapeRules(read.label, read.shapes ?? []);
}
