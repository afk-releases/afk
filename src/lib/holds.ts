import { AGREEMENT_SUBJECT, type AmendedDocument } from "./domain/amendments";
import { WORKING_AGREEMENT_TITLE } from "./domain/sessions";
import { isCredentialJob } from "./domain/credentials";
import { PROBE_PROVIDERS, type AskCheck, type AskField, type AskPaste, type AskStep, type AskThen, type AskWorking, type CredentialProbe, type Todo, type ListedTodo, type TodoHold } from "./domain/todos";
import { CREDENTIAL_SCOPES, type AskKeyPaste, type CredentialScope } from "./domain/credentials";
import { MAX_ANSWER_CHARS, takesAnswers } from "./domain/ask-ticks";
import { WALL_LABEL } from "./walls";
import { clickOpChip } from "./click-op";

/**
 * Asks and trust todos are holds (AFK-525, part 1 of AFK-522's plan): the
 * one reading of `Todo.hold`, pure and store-free as `needs.ts` is, so
 * Start's refusal, Ready's, the sweep and the pane all say the same thing.
 *
 * A hold is a todo whose next step is not a Do's. An **ask** is the narrow
 * act one of the four walls (`walls.ts`) leaves the user — a credential only
 * they can make or grant, a dashboard act, a named person's act, an identity
 * check, something physical — as numbered steps the user follows, each
 * with its facts, never the task behind it (AFK-464, AFK-684). It lifts
 * itself when its done-check passes, or on the user's Done, which runs that
 * check first (`ask-close.ts`); the user may instead hand it back as work, at which it stops
 * being a hold for good (`ask-hand-back.ts`). A **trust** todo carries one Ops
 * policy amendment, and closes once the amendment is accepted and its
 * entries derived. The work `needs` the hold, so the ready sweep (ADR 0028)
 * holds the work and starts it when the hold closes done: nothing here is
 * stored but the mark.
 */

type HoldEnd = Pick<ListedTodo, "hold" | "ref">;

/** Each hold as a sentence names it: "an ask", "a trust todo", "a linked todo", "a request" (AFK-14295). */
export const HOLD_WORD: Record<TodoHold, string> = { ask: "an ask", trust: "a trust todo", issue: "a linked todo", request: "a request" };

/** Why Start, the sweep and Ready never put a Do on this todo, or null where it is work. */
export function holdRefusal(todo: HoldEnd): string | null {
  if (todo.hold === "ask") {
    return `${todo.ref} is an ask — its steps are the user's, behind a wall, so no Do is started on it; it closes on Done once its check passes, or the user hands it back as work`;
  }
  if (todo.hold === "trust") {
    return `${todo.ref} is a trust todo — it closes once its amendment is accepted, and any entries it carries derived, so no Do is started on it`;
  }
  if (todo.hold === "issue") {
    return `${todo.ref} is a linked todo — it stands for an issue afk filed in another team's tracker and waits on that team, so no Do is started on it`;
  }
  if (todo.hold === "request") {
    return `${todo.ref} is a request — it asks a team outside afk for what work needs, and closes once they answer, so no Do is started on it`;
  }
  return null;
}

/** An ask's wall as it reads beside its action: "No machine access · Stripe", or null where it has none yet. */
export function sayAskWorking(working: AskWorking | null): string | null {
  if (!working) return null;
  return working.platform ? `${WALL_LABEL[working.wall]} · ${working.platform}` : WALL_LABEL[working.wall];
}

/** A platform's name as its words (AFK-7278): lower case, with punctuation and spaces dropped between them. */
function platformWords(name: string): string[] {
  return name.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/**
 * The platforms one `ask_platform` names (AFK-7278): a parenthesis only
 * narrows the name, as "AWS (IAM and Amazon Bedrock)" does, so it is dropped,
 * and "GitHub and AWS" names two.
 */
function platformParts(name: string): string[][] {
  return name
    .replace(/\([^)]*\)/g, " ")
    .split(/\s+and\s+|[,&+/]/i)
    .map(platformWords)
    .filter((w) => w.length > 0);
}

function runsInside(short: string[], long: string[]): boolean {
  for (let i = 0; i + short.length <= long.length; i++) {
    if (short.every((w, k) => long[i + k] === w)) return true;
  }
  return false;
}

/**
 * Whether two asks name one platform (AFK-7278). `ask_platform` is free text,
 * so the match is case-insensitive and on the platform's own name: one
 * name's words run whole inside the other's, so "Azure" and "Microsoft
 * Azure" are one platform, as are "Grafana" and "Grafana Cloud", and
 * "GitHub" and "github.com"; a parenthesis is dropped, and a name of two
 * platforms joined by "and" matches either. A loose match costs the ops manager one call
 * again; a missed one costs the user a second Inbox item.
 */
export function samePlatform(a: string, b: string): boolean {
  return platformParts(a).some((x) => platformParts(b).some((y) => (x.length <= y.length ? runsInside(x, y) : runsInside(y, x))));
}

/**
 * Whether an open ask is sent back (AFK-864): the user said "Can't do
 * this…", and the ops manager has not raised it again since. The one
 * reading of the stamp, so the pane, the Inbox, a row on Plan, a ref's card
 * and `read_asks` agree. A rewrite clears it by stamping `askRaisedAt`
 * later, so the last send-back stays on the row for Metrics and History.
 */
export function isSentBack(todo: Pick<ListedTodo, "hold" | "state" | "sentBackAt" | "askRaisedAt">): boolean {
  if (todo.hold !== "ask" || todo.state !== "open" || todo.sentBackAt === null) return false;
  return todo.askRaisedAt === null || todo.askRaisedAt < todo.sentBackAt;
}

/**
 * The chip by an ask's ref (AFK-684): "Ask · No machine access · Stripe", or
 * "Ask" where it names no wall yet; "Ask · sent back" while it waits on its
 * asker (AFK-864).
 */
export function askChip(todo: Pick<ListedTodo, "askWorking" | "hold" | "state" | "sentBackAt" | "askRaisedAt" | "clickOp">): string {
  // A click op's chip names its platform (AFK-10219): "Click op · GitHub".
  if (todo.clickOp) return isSentBack(todo) ? `${clickOpChip(todo.clickOp)} · sent back` : clickOpChip(todo.clickOp);
  if (isSentBack(todo)) return "Ask · sent back";
  const wall = sayAskWorking(todo.askWorking);
  return wall ? `Ask · ${wall}` : "Ask";
}

/** A trust todo's amendment, by the document it edits (AFK-2064): one with none read yet is the Ops policy's, as most are. */
const TRUST_AMENDMENT: Record<AmendedDocument, string> = {
  ops_manager: "an Ops policy amendment",
  security_lead: "a Security standard amendment",
  tech_lead: "a Quality register amendment",
  delivery_lead: "a Balance standard amendment",
  architect: "an Architecture change",
};

/** The document a trust todo's amendment edits, by name (AFK-3452): its page's Details say "Amends Ops policy". */
const AMENDED_DOCUMENT: Record<AmendedDocument, string> = {
  ops_manager: "Ops policy",
  security_lead: "Security standard",
  tech_lead: "Quality register",
  delivery_lead: "Balance standard",
  architect: "Architecture",
};

/** On an unmanaged product the ops manager's names its Working agreement instead (`agreement`, AFK-11833). */
export function amendedDocumentName(amends: AmendedDocument | null | undefined, agreement = false): string {
  return agreement ? WORKING_AGREEMENT_TITLE : AMENDED_DOCUMENT[amends ?? "ops_manager"];
}

/** "an Ops policy amendment", "a Security standard amendment", "a Working agreement amendment": what a trust todo carries, as a phrase. */
export function trustAmendment(amends: AmendedDocument | null | undefined, agreement = false): string {
  return agreement ? `a ${AGREEMENT_SUBJECT}` : TRUST_AMENDMENT[amends ?? "ops_manager"];
}

/**
 * The one line the todo pane shows under a trust todo's title, naming the
 * document its amendment edits (AFK-2064); an ask's pane leads with its
 * steps instead (AFK-684).
 */
export function holdLine(todo: Pick<ListedTodo, "hold">, amends?: AmendedDocument | null, agreement = false): string | null {
  if (todo.hold === "trust") return `Trust · waiting on ${trustAmendment(amends, agreement)}`;
  return null;
}

/**
 * An ask's steps (AFK-684): its own, or for an ask filed before steps, its
 * one action as one step, until the ops manager rewrites it. Empty on a
 * todo that is not an ask, or an ask with neither.
 */
export function askStepsOf(todo: Pick<ListedTodo, "hold" | "askSteps" | "holdAction">): AskStep[] {
  if (todo.askSteps && todo.askSteps.length > 0) return todo.askSteps;
  return todo.holdAction ? [{ text: todo.holdAction }] : [];
}

/**
 * An ask's steps as one line of text, numbered, for a reader that prints no
 * list: the hand-back line in a body, and `read_readiness`. A fence reads
 * as its first line of code (`flattenFences`, AFK-10865).
 */
export function sayAskSteps(todo: Pick<ListedTodo, "hold" | "askSteps" | "holdAction">): string | null {
  const steps = askStepsOf(todo).map((s) => flattenFences(s.text));
  if (steps.length === 0) return null;
  if (steps.length === 1) return steps[0];
  return steps.map((s, i) => `${i + 1}. ${s}`).join(" ");
}

/** A line that opens or closes a fenced block: three or more backticks or tildes, then the info string. */
const FENCE_LINE = /^\s*(`{3,}|~{3,})(.*)$/;

type FencePart = { words: string } | { code: string[]; closed: boolean };

/** A text's lines, outside a fence one by one and inside each fence together, without its marks and info string. */
function fenceParts(text: string): FencePart[] {
  const parts: FencePart[] = [];
  let open: { mark: string; code: string[] } | null = null;
  for (const line of text.split("\n")) {
    const fence = FENCE_LINE.exec(line);
    if (!open) {
      if (fence) open = { mark: fence[1], code: [] };
      else parts.push({ words: line });
    } else if (fence && fence[1][0] === open.mark[0] && fence[1].length >= open.mark.length && !fence[2].trim()) {
      parts.push({ code: open.code, closed: true });
      open = null;
    } else open.code.push(line);
  }
  if (open) parts.push({ code: open.code, closed: false });
  return parts;
}

/** A text's fenced blocks, each as its lines of code, and the words outside them (AFK-10865); `unclosed` where the last never closes. */
export function readFences(text: string): { outside: string; fences: string[][]; unclosed: boolean } {
  const parts = fenceParts(text);
  return {
    outside: parts.flatMap((p) => ("words" in p ? [p.words] : [])).join("\n").trim(),
    fences: parts.flatMap((p) => ("code" in p ? [p.code] : [])),
    unclosed: parts.some((p) => "code" in p && !p.closed),
  };
}

/** A fence as one line: its first line of code in inline code marks, with " …" where more lines follow. */
function flatFence(code: string[]): string {
  const lines = code.map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return "";
  const marks = lines[0].includes("`") ? ["`` ", " ``"] : ["`", "`"];
  return `${marks[0]}${lines[0]}${marks[1]}${lines.length > 1 ? " …" : ""}`;
}

/**
 * A text on one line, each fenced block as its first line of code, without
 * the info string, and " …" where more lines follow (AFK-10865): for a view
 * that gives a step one line, such as the Inbox snippet or a body's
 * hand-back line, where a fence would draw as broken markdown. The code
 * keeps inline code marks, which a plain reader strips.
 */
export function flattenFences(text: string): string {
  return fenceParts(text)
    .map((p) => ("words" in p ? p.words : flatFence(p.code)))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Where a command line carries a `#` comment (AFK-10865): a `#` at the
 * start or after a space, outside quotes. A person's zsh, with no
 * `interactivecomments`, passed the words after one to the command as
 * arguments (24 Nov 2026).
 */
export function hasHashComment(line: string): boolean {
  let quote: string | null = null;
  // Whether this character starts a word: at the line's start, or after a space no backslash escaped.
  let wordStart = true;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    const starts = wordStart;
    wordStart = false;
    if (quote) {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) quote = null;
    } else if (c === "\\") i++;
    else if (c === "'" || c === '"') quote = c;
    else if (/\s/.test(c)) wordStart = true;
    else if (c === "#" && starts) return true;
  }
  return false;
}

/** A step's markdown as plain words, for a one-line row: a link reads as its text, and emphasis and code marks go. */
export function plainStep(text: string): string {
  return text.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/\*\*|__|`/g, "");
}

/** The step's slot, where an ask has one (AFK-684): a key's, or a plain value's on an ask filed before fields (AFK-1173), which reads as a text field (`fieldsOf`). */
export function pasteStep(todo: Pick<ListedTodo, "hold" | "askSteps" | "holdAction">): AskPaste | null {
  return askStepsOf(todo).find((s) => s.paste)?.paste ?? null;
}

/** The slot that takes a key in place, where an ask has one (AFK-684): its Save writes the Credentials card and closes the ask. */
export function keyStep(todo: Pick<ListedTodo, "hold" | "askSteps" | "holdAction">): AskKeyPaste | null {
  const slot = pasteStep(todo);
  return slot && !slot.plain ? slot : null;
}

/** Whether a check is one the platform runs itself, with no agent: the checks Done runs before it closes (AFK-684). */
export function isFixedCheck(check: AskCheck | null): check is Exclude<AskCheck, { kind: "assembly" }> {
  return check?.kind === "key_vault_secret" || check?.kind === "credential";
}

/** Whether closing this todo done goes through its check (AFK-684): an open ask with a fixed one. */
export function gatedClose(todo: Pick<ListedTodo, "hold" | "state" | "holdCheck">): boolean {
  return todo.hold === "ask" && todo.state === "open" && isFixedCheck(todo.holdCheck);
}

/** Whose Credentials card a scope names, as the pane says it. */
function sayScope(scope: CredentialScope): string {
  return scope === "client" ? "the client's" : "this product's";
}

/**
 * The pane's *Done when* line (AFK-684), finishing "Done when …": what
 * closes the ask, and how the platform knows.
 */
export function doneWhen(todo: Pick<ListedTodo, "hold" | "askSteps" | "holdAction" | "holdCheck">): string {
  const check = todo.holdCheck;
  // An ask whose steps take answers has no check (decision 10, AFK-10867): Done sends them and closes it.
  if (takesAnswers(todo)) return "you press Done with every step answered. Nothing can check this for you.";
  if (keyStep(todo) && check?.kind === "credential" && check.probe) {
    return `the key is saved and ${sayProbe(check.probe)}. Saving it runs that call, and the ask closes itself; where the key is refused it stays saved, so fix the account and press Done to try it again.`;
  }
  if (keyStep(todo)) return "the key is saved. Saving it runs the check, and the ask closes itself, so there is no Done to press.";
  if (check?.kind === "key_vault_secret") {
    return `the secret ${check.secret} exists in ${check.vault}. afk can't read a Key Vault (AFK-4533), so once it does, press Done and close it anyway.`;
  }
  if (check?.kind === "credential") {
    const probed = check.probe ? ` and ${sayProbe(check.probe)}` : "";
    return `${check.name} is on ${sayScope(check.scope)} Credentials card${probed}. afk checks every five minutes, and straight away when you press Done.`;
  }
  if (check?.kind === "assembly") return `${check.check}. The ops manager checks it about once a day, or you press Done.`;
  return "you press Done. Nothing can check this for you.";
}

/**
 * What closes an open hold, as its journey's Closed step says it (AFK-1997):
 * off `doneWhen`'s own branches, so the step and the pane's *Done when* line
 * agree, with the whole sentence as its title. A paste ask closes on saving,
 * a fixed check on passing, and only an accepted amendment closes a trust
 * todo done.
 */
export function holdClosedWhen(
  todo: Pick<ListedTodo, "hold" | "askSteps" | "holdAction" | "holdCheck"> & { clickOp?: ListedTodo["clickOp"] },
): { words: string; title: string } | null {
  if (todo.hold === "trust") {
    return { words: "once its amendment is accepted", title: "Its role closes it once you accept its amendment and any entries it names are made" };
  }
  if (todo.hold !== "ask") return null;
  // A click op on afk's own Settings closes once its Approve has made the change, which no browser of afk's does (AFK-10224, AFK-10221).
  if (todo.clickOp?.settings) {
    return { words: "once Approve makes the change", title: "afk closes it once your Approve has sent its one change from your own browser and afk reads it made" };
  }
  // A click op closes once afk's browser has done it (AFK-10220), or on your Done where you do it yourself.
  if (todo.clickOp) {
    return { words: "once afk does it", title: `afk closes it once its browser has done what was approved${isFixedCheck(todo.holdCheck) ? " and its check passes" : ""}, or you press Done where you do it yourself` };
  }
  const check = todo.holdCheck;
  const paste = keyStep(todo);
  const words = takesAnswers(todo)
    ? "once you press Done"
    : paste
      ? check?.kind === "credential" && check.probe
        ? "once the key is saved and accepted"
        : "once the key is saved"
      : check?.kind === "key_vault_secret"
        ? "once you close it anyway"
        : isFixedCheck(check)
          ? "once its check passes"
          : check?.kind === "assembly"
            ? "once you press Done or the ops manager checks"
            : "once you press Done";
  return { words, title: `Done when ${doneWhen(todo)}` };
}

/** How an ask's check reads beside it, for a tool's view and the information slide. */
export function sayAskCheck(check: AskCheck | null): string | null {
  if (!check) return null;
  if (check.kind === "key_vault_secret") {
    return `closed by the user once the secret ${check.secret} exists in Key Vault ${check.vault}, which afk can't read`;
  }
  if (check.kind === "credential") {
    const probed = check.probe ? ` and ${sayProbe(check.probe)}` : "";
    return `closes itself once ${check.name} is on ${sayScope(check.scope)} Credentials card${probed}`;
  }
  return `checked by the ops manager: ${check.check}`;
}

/**
 * Why a Key Vault check or wait is refused (AFK-4533): the hub holds no
 * `az` and no client's Azure sign-in, and reaching a client's vault from it
 * would cross the client boundary, so nothing can run one.
 */
export const KEY_VAULT_REFUSAL =
  "afk reads no Key Vault, so a key_vault check or wait is refused: nothing afk runs holds a client's Azure sign-in. Where the key also goes on afk's Credentials card, check that with `credential`; otherwise give the ask `at_assembly`, a line the ops manager checks about once a day, and a todo a `written` wait with a re-check date.";

/** A credential's name is the variable its card gives a spawn, as `credential-files.ts`'s `readEnvVar` holds it. */
const ENV_VAR = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** An ask's check as a tool was handed it, or the reason it cannot be one. */
export function readAskCheck(raw: {
  /** Refused (AFK-4533), and served only so a caller hears why. */
  key_vault?: { vault: string; secret: string } | null;
  credential?: { scope: string; name: string; probe?: { provider: string; region?: string } | null } | null;
  at_assembly?: string | null;
}): { check: AskCheck | null } | { error: string } {
  if (raw.key_vault) return { error: KEY_VAULT_REFUSAL };
  if ([raw.credential, raw.at_assembly].filter(Boolean).length > 1) {
    return { error: "an ask carries one check: credential or at_assembly, not two" };
  }
  if (raw.credential) {
    const scope = raw.credential.scope;
    if (!(CREDENTIAL_SCOPES as readonly string[]).includes(scope)) {
      return { error: `a credential check reads the product's or the client's card — "${scope}" is neither` };
    }
    const name = raw.credential.name.trim();
    if (!ENV_VAR.test(name)) {
      return { error: `"${name}" is not a credential's name — it is the environment variable on the Credentials card, e.g. STRIPE_TEST_KEY` };
    }
    if (!raw.credential.probe) return { check: { kind: "credential", scope: scope as CredentialScope, name } };
    const probe = readProbe(raw.credential.probe);
    if ("error" in probe) return probe;
    return { check: { kind: "credential", scope: scope as CredentialScope, name, probe: probe.probe } };
  }
  const check = raw.at_assembly?.trim();
  if (check) return { check: { kind: "assembly", check } };
  return { check: null };
}

/** An AWS Region's name, as the probe puts it in a hostname: checked at filing, so a probe only ever reaches AWS. */
const AWS_REGION = /^[a-z]{2}(-[a-z]+)+-\d{1,2}$/;

/** A credential check's probe as a tool was handed it (AFK-920), or the reason it cannot be one. */
export function readProbe(raw: { provider: string; region?: string }): { probe: CredentialProbe } | { error: string } {
  if (!(PROBE_PROVIDERS as readonly string[]).includes(raw.provider)) {
    return { error: `a probe names its provider — one of ${PROBE_PROVIDERS.join(", ")}; "${raw.provider}" is none` };
  }
  if (raw.provider === "anthropic") {
    if (raw.region) return { error: "the Claude API's probe takes no region" };
    return { probe: { provider: "anthropic" } };
  }
  const region = raw.region?.trim() ?? "";
  if (!AWS_REGION.test(region)) {
    return { error: `${raw.provider}'s probe names the AWS Region its key is for, e.g. eu-north-1 — "${region}" is not one` };
  }
  return { probe: { provider: raw.provider as "bedrock_api_key" | "aws_iam", region } };
}

/** What a probe asks of the provider, as the pane and a tool's view say it. */
export function sayProbe(probe: CredentialProbe): string {
  if (probe.provider === "anthropic") return "Anthropic accepts it for a one-token Claude call";
  return `AWS accepts it for a one-token Claude call on Bedrock in ${probe.region}`;
}

/**
 * The most steps an ask takes, and the longest a step's words may be
 * outside its fence (AFK-684, AFK-10865): a paragraph is not a step. A
 * step's command is one fence of at most 1,000 characters.
 */
export const MAX_ASK_STEPS = 8;
export const MAX_ASK_STEP_CHARS = 300;
export const MAX_ASK_FENCE_CHARS = 1000;

/** The most fields one step takes, and a choice's options (AFK-10867): a step is one act, and five choices still stand one to a row on a phone. */
export const MAX_STEP_FIELDS = 3;
export const MIN_CHOICES = 2;
export const MAX_CHOICES = 5;
const MAX_LABEL_CHARS = 80;
const MAX_OPTION_CHARS = 60;

/** An option of a choice as a tool hands it in: its words, or its words and the short text box picking it opens (AFK-11610). */
export type RawAskOption = string | { option: string; then?: RawAskThen };
export type RawAskThen = { label: string; pattern?: string; example?: string };

/** A step's field as a tool hands it in (AFK-10867). `then` belongs on a choice's option, and is refused anywhere else (AFK-11610). */
export type RawAskField = { kind: string; name: string; label: string; options?: RawAskOption[]; pattern?: string; example?: string; then?: unknown };

/** Why an ask with fields can't have a check or a key step (decision 10): each of those closes the ask with its fields unanswered. */
const FIELDS_ALONE =
  "an ask whose steps take answers closes on Done alone, so it takes no check and no key step: a key's Save, a check's sweep and at_assembly each close an ask with its fields unanswered. File the key or the check as an Ask of its own";

/**
 * An ask's steps as a tool was handed them, checked against its check, or
 * the reason they cannot be (AFK-684). 1 to 8 steps, each at most about
 * 300 characters outside its command, which is at most one fence of 1,000
 * with no `#` comment (AFK-10865); at most one paste slot, for a key, and
 * only where the check is that same credential, since saving the key is
 * what closes the ask. A step takes answers as fields (AFK-10867): a choice
 * of 2 to 5 options, or one line of text with an optional pattern and
 * example, each named for the closing line and unique on the ask. An ask
 * with fields takes no check and no key step (decision 10). A plain slot
 * is refused, pointing at a text field: one filed before fields still
 * reads as one (decision 16).
 */
export function readAskSteps(
  raw: { text: string; paste?: { name: string; plain?: boolean; pattern?: string; scope?: string; jobs?: string[]; todos?: string[] } | null; fields?: RawAskField[] | null }[],
  check: AskCheck | null,
): { steps: AskStep[] } | { error: string } {
  if (raw.length < 1 || raw.length > MAX_ASK_STEPS) {
    return { error: `an ask is 1 to ${MAX_ASK_STEPS} steps — ${raw.length} given` };
  }
  const steps: AskStep[] = [];
  let pastes = 0;
  const names = new Set<string>();
  for (const [i, step] of raw.entries()) {
    const text = step.text.trim();
    if (!text) return { error: `step ${i + 1} is blank` };
    const read = readFences(text);
    if (read.outside.length > MAX_ASK_STEP_CHARS) {
      return { error: `step ${i + 1} is ${read.outside.length} characters outside its command — a step is one act, at most ${MAX_ASK_STEP_CHARS}; split it, or move the why to the body` };
    }
    if (read.unclosed) return { error: `step ${i + 1} opens a fenced block it never closes — end the command with a line of three backticks` };
    if (read.fences.length > 1) {
      return { error: `step ${i + 1} has ${read.fences.length} fenced blocks — a step holds one command; join them in one fence, or split the step` };
    }
    const fence = read.fences[0]?.join("\n") ?? "";
    if (fence.length > MAX_ASK_FENCE_CHARS) {
      return { error: `step ${i + 1}'s command is ${fence.length} characters — at most ${MAX_ASK_FENCE_CHARS}; split it across steps, or have a session make it one script` };
    }
    const commented = read.fences[0]?.findIndex(hasHashComment) ?? -1;
    if (commented >= 0) {
      return { error: `step ${i + 1}'s command line ${commented + 1} carries a # comment — a shell without interactive comments passes its words to the command; move the note to the step's words` };
    }
    const stepFields = readStepFields(step, i + 1, check, names);
    if ("error" in stepFields) return stepFields;
    const fields = stepFields.fields;
    if (!step.paste) {
      steps.push({ text, ...(fields.length > 0 ? { fields } : {}) });
      continue;
    }
    pastes++;
    const name = step.paste.name.trim();
    if (step.paste.plain) {
      return { error: `step ${i + 1}'s plain slot is a text field now: give the step fields: [{ kind: "text", name: "${name || "NAME"}", label, pattern, example }], which the person's tick saves and Done sends` };
    }
    if (step.paste.pattern !== undefined) {
      return { error: `step ${i + 1}'s paste slot is for a key — a key takes no pattern` };
    }
    const raw = { scope: step.paste.scope ?? "", jobs: step.paste.jobs ?? [] };
    const jobs = raw.jobs.filter(isCredentialJob);
    if (check?.kind !== "credential" || check.name !== name || check.scope !== raw.scope) {
      return { error: `step ${i + 1}'s paste slot saves ${name || "a key"} — give the ask the credential check for that same name and scope, so saving it closes the ask; a value that is no key is a text field on its step` };
    }
    if (jobs.length === 0 || jobs.length !== raw.jobs.length) {
      return { error: `step ${i + 1}'s paste slot names the jobs the key reaches, from the Credentials card's — ${JSON.stringify(raw.jobs)} is not that` };
    }
    const todos = [...new Set((step.paste.todos ?? []).map((t) => t.trim()).filter(Boolean))];
    if (todos.length > 0 && (check.scope !== "product" || jobs.some((job) => job !== "do"))) {
      return { error: `step ${i + 1}'s paste slot names todos, so the key reaches only their Dos and their Verifies — give it scope product and jobs ["do"]` };
    }
    steps.push({ text, paste: { name, scope: check.scope, jobs: [...new Set(jobs)], ...(todos.length > 0 ? { todos } : {}) } });
  }
  if (pastes > 1) return { error: "an ask takes one value in place — one paste slot, on the step that ends in it" };
  return pastes > 0 && names.size > 0 ? { error: `this ask takes a key and answers — ${FIELDS_ALONE}` } : { steps };
}

/**
 * A step's fields as a tool handed them in (AFK-10867), each read by
 * `readAskField` and named apart from every other on the ask (`names`
 * gathers them), at most `MAX_STEP_FIELDS`, and none beside a check.
 */
function readStepFields(
  step: { fields?: RawAskField[] | null },
  n: number,
  check: AskCheck | null,
  names: Set<string>,
): { fields: AskField[] } | { error: string } {
  const fields: AskField[] = [];
  for (const raw of step.fields ?? []) {
    const read = readAskField(raw, n);
    if ("error" in read) return read;
    if (names.has(read.field.name)) return { error: `step ${n}'s field ${read.field.name} has the name of another field on this ask — each answer has a name of its own` };
    names.add(read.field.name);
    fields.push(read.field);
  }
  if (fields.length > MAX_STEP_FIELDS) return { error: `step ${n} takes ${fields.length} answers — at most ${MAX_STEP_FIELDS}; split the step` };
  if (fields.filter((f) => f.kind === "output").length > 1) return { error: `step ${n} takes two outputs — one command's output to a step; split the step` };
  if (fields.length > 0 && check) return { error: `step ${n} takes an answer — ${FIELDS_ALONE}` };
  return { fields };
}

/** One field as a tool handed it in (AFK-10867), or why it cannot be one. */
function readAskField(raw: RawAskField, n: number): { field: AskField } | { error: string } {
  const name = raw.name.trim();
  if (!ENV_VAR.test(name)) {
    return { error: `step ${n}'s field "${name}" is not a name — a variable-like name the closing line records it under, e.g. VERSION_SHOWN` };
  }
  const label = raw.label.trim();
  const refused = labelRefusal(label) ?? (raw.then !== undefined ? THEN_ON_A_FIELD : null);
  if (refused) return { error: `step ${n}'s field ${name} ${refused}` };
  if (raw.kind === "choice") return readChoice(raw, `step ${n}'s choice ${name}`, { name, label });
  if (raw.kind === "output") return readOutput(raw, `step ${n}'s output ${name}`, { name, label });
  if (raw.kind !== "text") return { error: `step ${n}'s field ${name} is a choice, a text or an output, not "${raw.kind}"` };
  return readText(raw, `step ${n}'s field ${name}`, { name, label });
}

/** Why a field's then is refused (AFK-11610): then goes on an option. */
const THEN_ON_A_FIELD = 'takes no then — then goes on one of a choice\'s options, { option: "Differs", then: { label, pattern, example } }, which opens a short text box once picked';

/** Why a field's label can't be one, or null. */
function labelRefusal(label: string): string | null {
  return !label || label.length > MAX_LABEL_CHARS ? `has a label of 1 to ${MAX_LABEL_CHARS} characters, the words the pane shows over it` : null;
}

/** A box for what a command printed (AFK-10868): its name and label alone, since afk takes whatever the command printed and takes the secrets out. */
function readOutput(raw: RawAskField, said: string, named: { name: string; label: string }): { field: AskField } | { error: string } {
  if ((["options", "pattern", "example"] as const).some((k) => raw[k] !== undefined)) {
    return { error: `${said} takes no options, pattern or example — it holds whatever the command printed` };
  }
  return { field: { kind: "output", ...named } };
}

/**
 * A choice's options as handed in: 2 to 5, each one line, none twice, and
 * no pattern or example. An option may carry `then` (AFK-11610): the label
 * of a short text box that picking it opens, with a pattern and example as
 * a text field takes, kept by option beside the options' words.
 */
function readChoice(raw: RawAskField, said: string, named: { name: string; label: string }): { field: AskField } | { error: string } {
  if (raw.pattern !== undefined || raw.example !== undefined) return { error: `${said} takes options, not a pattern or an example` };
  const given = raw.options ?? [];
  const options = given.map((o) => (typeof o === "string" ? o : o.option).trim());
  const refused = optionsRefusal(options);
  if (refused) return { error: `${said} ${refused}` };
  const then = readThens(given, options, said);
  if ("error" in then) return then;
  return { field: { kind: "choice", ...named, options, ...(Object.keys(then.then).length > 0 ? { then: then.then } : {}) } };
}

/** Why a choice's options can't be its options, or null: 2 to 5, each one line, none twice. */
function optionsRefusal(options: string[]): string | null {
  if (options.length < MIN_CHOICES || options.length > MAX_CHOICES) {
    return `has ${options.length} options — a choice is ${MIN_CHOICES} to ${MAX_CHOICES}; more than that is a text field`;
  }
  if (options.some((o) => !o || o.length > MAX_OPTION_CHARS)) return `has an option blank or over ${MAX_OPTION_CHARS} characters`;
  return new Set(options).size !== options.length ? "lists an option twice" : null;
}

/** The then each option carries (AFK-11610), by its words, or the first that can't be one. */
function readThens(given: RawAskOption[], options: string[], said: string): { then: Record<string, AskThen> } | { error: string } {
  const then: Record<string, AskThen> = {};
  for (const [i, o] of given.entries()) {
    if (typeof o === "string" || o.then === undefined) continue;
    const read = readThen(o.then, `${said}'s option ${options[i]}`);
    if ("error" in read) return read;
    then[options[i]] = read.then;
  }
  return { then };
}

/** The short text box an option opens (AFK-11610): a label as a field's, and a pattern and example as a text's. */
function readThen(raw: RawAskThen, said: string): { then: AskThen } | { error: string } {
  const label = raw.label.trim();
  if (!label || label.length > MAX_LABEL_CHARS) return { error: `${said}'s then has a label of 1 to ${MAX_LABEL_CHARS} characters, the words the pane shows over its box` };
  const shape = readShape(raw, `${said}'s then`);
  return "error" in shape ? shape : { then: { label, ...shape.shape } };
}

/** A text as handed in: no options, and its pattern and example (`readShape`). */
function readText(raw: RawAskField, said: string, named: { name: string; label: string }): { field: AskField } | { error: string } {
  if (raw.options !== undefined) return { error: `${said} takes no options — where the answers are known, make it a choice` };
  const shape = readShape(raw, said);
  return "error" in shape ? shape : { field: { kind: "text", ...named, ...shape.shape } };
}

/** A line's pattern and example as handed in, a text's or an option's words' (AFK-11610): a pattern that compiles, and one line of example it matches. */
function readShape(raw: { pattern?: string; example?: string }, said: string): { shape: { pattern?: string; example?: string } } | { error: string } {
  const pattern = raw.pattern?.trim() || undefined;
  const bad = pattern ? readPlainPattern(pattern) : null;
  if (bad) return { error: `${said}'s pattern ${bad}` };
  const example = raw.example?.trim();
  const refused = exampleRefusal(example, pattern);
  if (refused) return { error: `${said}'s ${refused}` };
  return { shape: { ...(pattern ? { pattern } : {}), ...(example ? { example } : {}) } };
}

/** Why a text's example can't be one, or null: one line, and matching the pattern where there is one. */
function exampleRefusal(example: string | undefined, pattern: string | undefined): string | null {
  if (example === undefined) return null;
  if (!oneLine(example)) return `example is one line of 1 to ${MAX_ANSWER_CHARS} characters`;
  if (!pattern || new RegExp(pattern, "u").test(example)) return null;
  return `example "${example}" doesn't match its own pattern ${pattern}`;
}

function oneLine(text: string): boolean {
  return text.length > 0 && text.length <= MAX_ANSWER_CHARS && !/[\r\n]/.test(text);
}

const MAX_PATTERN_CHARS = 200;

/** Why a text field's pattern cannot be one, or null where it compiles. */
function readPlainPattern(pattern: string): string | null {
  if (pattern.length > MAX_PATTERN_CHARS) return `is ${pattern.length} characters — at most ${MAX_PATTERN_CHARS}`;
  try {
    new RegExp(pattern, "u");
    return null;
  } catch (err) {
    return `is not a regular expression: ${(err as Error).message}`;
  }
}
