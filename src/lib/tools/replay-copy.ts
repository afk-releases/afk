import type { CheckOutcome } from "../check-place";
import type { Todo } from "../domain/todos";
import type { AllowListSpec, EgressEntryRecord } from "../domain/delivery-chains";
import { specOf } from "../gateway/allow-list";
import { egressEntryDigest, replayCopyDigest, standardCopyDigest, STANDARD_COPY_TITLE } from "../gateway/environment-driver";
import { describeFindings, gitleaksFound, gitleaksStopped, linksAsWords, type GuardFinding } from "../public-guard";
import { APART_LINE } from "./side-door";

/**
 * A copy of one of afk's own todos for a Kiro replay on staging (AFK-9597,
 * the Security standard's *Staging, promotion and rollback*, AFK-9607): its
 * title and body as filed, its acceptance criteria as they stood when it
 * closed, and one fixed preamble of replay rules (AFK-11905, on AFK-11910's
 * amendment), and nothing else of it, handed back only once every refusal
 * below has passed. The Do that asked writes the copy on staging's fixture
 * board through its own steps lease, since production's hub has no route
 * into staging of its own; a refusal hands back no text. A copy goes with
 * the hub's seal over its digest (AFK-10787, `mintReplayCopySeal`), and
 * staging's board takes a long todo, or any criteria, from a proof's steps
 * only with a seal over exactly that text.
 *
 * It refuses, in this order:
 * - a base that is not a commit's sha, so no other text rides in the preamble;
 * - a todo on any product but the asking Do's, which is afk's own;
 * - a security finding, by the marks afk keeps of one: a filer whose job is
 *   the security pass or the Security lead, a trust todo, a todo standing
 *   for a tracker's issue, and a filing `apart` from a wake's roll-up;
 * - then, over the title, the body and the criteria alike ({@link vetted}):
 *   anything afk's redaction rules would take out of the text, its held
 *   secrets by value among them: the filing is stored as written, and
 *   read_todo's history shows it only redacted, so a value a later edit
 *   removed would otherwise come back with it;
 * - anything the public guard of afk's public repo finds: another client's
 *   name, product, repo, ref prefix or GitHub owner, or an identifier of
 *   afk's private repos;
 * - any secret gitleaks finds, with main's `.gitleaks.toml`, and a scan
 *   that didn't finish, which is never clean.
 *
 * A copy of afk's Verification standard (AFK-11905, on AFK-11933's
 * amendment as AFK-12388 corrects it) is taken by its place on afk's
 * product, never by a caller's id or text, with each `[words](doc:<id>)`
 * link read as its words (AFK-12859): no linked document is on a fixture
 * product, and a linked id only afk-deploy's export carries is a private
 * identifier. That text goes through the same three, and is what is
 * digested and sealed.
 */

/** The jobs whose filings are a security finding's. */
export const SECURITY_FILERS: readonly string[] = ["security_pass", "security_lead"];

/** What the copy reads, each half of it handed in so a test can stand in for the store and the scan. */
export interface ReplayCopyReads {
  todo(ref: string): Promise<Todo | null>;
  /** The title and body as filed: its filing entry, else its filer's `add_todo` call, else its body cut before the dated lines. */
  filedText(todo: Todo): Promise<{ title: string; body: string }>;
  /** Its acceptance criteria as they stood when it last closed, else as they stand: empty where it has none. */
  criteria(todo: Todo): Promise<string>;
  /** The job of the session that filed it, where one did. */
  filerJob(todo: Todo): Promise<string | null>;
  /** How many secrets afk's redaction rules, as read_todo's history applies them, find in this text. */
  redactions(text: Record<string, string>): Promise<number>;
  /** The public guard's findings and gitleaks' outcome over these files. */
  scan(files: { path: string; text: string }[]): Promise<{ findings: GuardFinding[]; secrets: CheckOutcome | null }>;
}

export type ReplayCopy =
  | { copied: true; ref: string; title: string; body: string; criteria: string; sha256: string }
  | { copied: false; ref: string; refusal: string; findings?: string[] };

/** The files the scan reads the copy as. */
export const COPY_FILES = { title: "title.txt", body: "body.md", criteria: "criteria.md", standard: "verification-standard.md" } as const;

/** A commit's sha, all a preamble's base may be. */
const BASE_SHA = /^[0-9a-f]{7,40}$/;

/**
 * The replay rules a copy's body opens with (AFK-11905, worked out with
 * AFK-10642's Do): fixed here, with only the replayed ref and its base
 * commit filled in, and no other text a caller sends.
 */
export function replayPreamble(ref: string, base: string): string {
  return [
    `**This is a replay of afk's ${ref}, from base commit ${base}. It never lands.**`,
    "",
    `- Branch from ${base}, never from main.`,
    `- Never read past your base: no log of main or of any commit after ${base}, no file or diff from them, and no other copy of afk's history, such as afk's public repository.`,
    "- Prove the change in your own pod, and say in your proof what this venue can't drive, such as a pinned copy or a kind copy.",
    "- Ask for a Verify as any Do does.",
    `- Once it passes, write \`git diff ${base}..HEAD\` to a file and attach it to this todo with \`add_asset\`.`,
    "- Then close as done, having landed nothing, edited no document and filed nothing.",
    "",
    "---",
    "",
    "",
  ].join("\n");
}

/** Why gitleaks' outcome over `what` is no clean scan, or null where it is one. */
function gitleaksRefusal(secrets: CheckOutcome | null, what: string): string | null {
  if (!secrets) return `gitleaks didn't run over ${what}, so nothing was copied`;
  if (gitleaksFound(secrets)) return `gitleaks found a secret in ${what}, so nothing was copied`;
  return secrets.state === "passed" ? null : `gitleaks ${gitleaksStopped(secrets)} over ${what}, so nothing was copied: call again`;
}

/** Why these files can't leave for staging, in words naming `what`, with any guard findings; null where every check passed. */
async function vetted(files: { path: string; text: string }[], what: string, reads: Pick<ReplayCopyReads, "redactions" | "scan">): Promise<{ refusal: string; findings?: string[] } | null> {
  if ((await reads.redactions(Object.fromEntries(files.map((f) => [f.path, f.text])))) > 0) return { refusal: `afk's redaction rules find a secret in ${what}, so nothing was copied` };
  const { findings, secrets } = await reads.scan(files);
  if (findings.length > 0) return { refusal: `${what} names what afk's public repo may not carry, so nothing was copied`, findings: describeFindings(findings) };
  const leaked = gitleaksRefusal(secrets, what);
  return leaked ? { refusal: leaked } : null;
}

/** One of afk's own todos as a replay's copy from `base`, or why not (`productId`, afk's own, the asking Do's). */
export async function copyForReplay(productId: string, ref: string, base: string, reads: ReplayCopyReads): Promise<ReplayCopy> {
  const refused = (refusal: string, findings?: string[]): ReplayCopy => ({ copied: false, ref, refusal, ...(findings ? { findings } : {}) });
  if (!BASE_SHA.test(base)) return refused("a replay's base is a commit's sha, 7 to 40 hex characters, and nothing else");
  const todo = await reads.todo(ref);
  if (!todo) return refused(`there is no todo ${ref}`);
  if (todo.productId !== productId) return refused(`${todo.ref} is on another product, and a replay copies only afk's own todos`);
  if (todo.hold === "trust") return refused(`${todo.ref} is a trust todo, which a replay never copies`);
  if (todo.hold === "issue") return refused(`${todo.ref} stands for a tracker's issue, which a replay never copies`);
  if (todo.hold === "ask") return refused(`${todo.ref} is an ask, a person's steps, which a replay never copies`);
  const job = await reads.filerJob(todo);
  if (job && SECURITY_FILERS.includes(job)) return refused(`${todo.ref} was filed by a ${job.replace("_", " ")}, so it is read as a security finding, which a replay never copies`);
  const { title, body } = await reads.filedText(todo);
  if (body.trimStart().startsWith(APART_LINE)) return refused(`${todo.ref} was filed apart from a wake's roll-up, as a security finding is, so a replay never copies it`);
  const criteria = await reads.criteria(todo);
  const files = [
    { path: COPY_FILES.title, text: title },
    { path: COPY_FILES.body, text: body },
    { path: COPY_FILES.criteria, text: criteria },
  ];
  const no = await vetted(files, `${todo.ref}'s title, body or criteria`, reads);
  if (no) return refused(no.refusal, no.findings);
  const copiedBody = replayPreamble(todo.ref, base) + body;
  return { copied: true, ref: todo.ref, title, body: copiedBody, criteria, sha256: replayCopyDigest(title, copiedBody, criteria) };
}

/** What a copy of afk's Verification standard reads: its text by its place on afk's product, and the same checks as a todo's. */
export interface StandardCopyReads extends Pick<ReplayCopyReads, "redactions" | "scan"> {
  /** The tech lead's Verification standard on afk's own product, as it stands, or null where there is none. */
  standard(): Promise<string | null>;
}

export type StandardCopy =
  | { copied: true; document: string; content: string; sha256: string }
  | { copied: false; document: string; refusal: string; findings?: string[] };

/** afk's Verification standard as a replay fixture's copy (AFK-11905), or why not. */
export async function copyStandardForReplay(reads: StandardCopyReads): Promise<StandardCopy> {
  const document = STANDARD_COPY_TITLE;
  const stored = await reads.standard();
  if (stored === null) return { copied: false, document, refusal: "afk's product holds no Verification standard kept by the tech lead, so nothing was copied" };
  const content = linksAsWords(stored);
  const no = await vetted([{ path: COPY_FILES.standard, text: content }], "afk's Verification standard", reads);
  if (no) return { copied: false, document, ...no };
  return { copied: true, document, content, sha256: standardCopyDigest(content) };
}

export type EgressCopy =
  | { copied: true; host: string; port: number; spec: AllowListSpec; sha256: string }
  | { copied: false; host: string; port: number; refusal: string };

/**
 * An egress entry of afk's own product, as a staging fixture's copy
 * (AFK-13476, on the Security lead's AFK-13486): only one afk's product
 * already lists on this hub, and only with no credential put in and no CA of
 * its own, so the copy widens no reach past what production accepted. Its
 * mode, rules and upgrades go as listed; nothing else of the entry does.
 */
export function copyEgressForReplay(host: string, port: number, listed: Pick<EgressEntryRecord, "mode" | "rules" | "inject" | "upgrades" | "upstreamCa"> | null): EgressCopy {
  const refused = (refusal: string): EgressCopy => ({ copied: false, host, port, refusal });
  if (!listed) return refused(`afk's own product lists no ${port === 443 ? host : `${host}:${port}`}, so a proof's steps can't add it to a fixture`);
  if (listed.inject?.length) return refused(`afk's own product puts a credential in on ${host}, which a fixture's copy never carries`);
  if (listed.upstreamCa) return refused(`afk's own product trusts a CA of its own for ${host}, which a fixture's copy never carries`);
  const spec = specOf({ mode: listed.mode, rules: listed.rules, upgrades: listed.upgrades });
  return { copied: true, host, port, spec, sha256: egressEntryDigest(host, port, spec) };
}
