import { EFFORT_LABEL, isEffortLevel, NO_EFFORT_LABEL } from "@/lib/domain/effort";
import type { ParkedWhy } from "@/lib/domain/activity";
import { peerMessageSent } from "@/lib/domain/peer-outcomes";
import type { SessionEvent } from "@/lib/domain/chrome-status";
import type { EffortLevel } from "@/lib/domain/effort";
import { jobWords, type Actor } from "@/lib/domain/jobs";
import type { CellSized, RestVerdict, SessionStatus } from "@/lib/domain/sessions";
import { clampedLine, wasClamped } from "./size-words";
import type { AttachmentRef } from "@/lib/attachments";
import { HELD_CARRIED_EVENT, HELD_REFUSED_EVENT, HELD_SENT_EVENT, heldRow, heldStateOf, type HeldState } from "./held-line";
import type { GrillView } from "./grill";
import { harnessBlock, harnessCallOf } from "./guardrails/afk-tool-harness";
import { COMMAND_FIELDS_REFUSED } from "./command-outcome";
import { countPlaceholders } from "./redaction-mark";
import { isDoFirstPrompt } from "./do-first-prompt";
import { TRANSCRIPT_KEPT_SUBTYPE, transcriptKeptWords } from "./transcript-keep";
import { STARTED_AFRESH_EVENT, startedAfreshLine, type AfreshReason } from "./fresh-start-words";
import type { AskQuestionSpec } from "./question-types";
import { PROOF_SESSION_NAME } from "./domain/proof-session";
import { SETTLED_WORDS } from "./domain/team-settled";
import { wikiAddressPath } from "./connections/confluence-url";

/** What afk parked a Do after (AFK-892, AFK-2973), as its parked line and its Inbox item say. */
export const PARKED_AFTER: Record<ParkedWhy, string> = {
  stalled: "after ten minutes stalled",
  asking: "after ten minutes still asking you",
  waiting: "after waiting an hour on a background task",
  refused: "after the cell gateway refused the session's token",
};

/** How afk ending a role session idle an hour reads in its transcript (AFK-8246). */
export const IDLE_END_LINE = "by afk after an hour idle";

/** The same for a Verify afk ended idle with no verdict (AFK-11200), its `session_ended` marked `verifyIdle`. */
export const VERIFY_IDLE_END_LINE = "by afk, idle with no verdict";

/** The same for a click op's driver afk signed out and ended idle with its run live (AFK-11406), its `session_ended` marked `driverIdle`. */
export const DRIVER_IDLE_END_LINE = "by afk, idle with the click op unfinished, signed out first";

/**
 * The same for a role's or an exploration's session afk ended idle to make
 * room for a session waiting on its cell (AFK-11533, AFK-14628), its
 * `session_ended` carrying `roomFor`: "by afk, idle, to make room for
 * AFK-12's Do", or for a role's or another session's pod, "… for a tech lead
 * session" or "… for an exploration", and for a check's or a recording's pod
 * (AFK-14833), "… for a landing's check" or "… for a journey's recording".
 */
export function roomEndLine(roomFor: { ref?: unknown; job?: unknown }): string {
  return `by afk, idle, to make room for ${roomWork(roomFor)}`;
}

/** The session a `roomFor` names: a Do or a Verify by its todo's ref where it has one, any other by its job. */
function roomWork(roomFor: { ref?: unknown; job?: unknown }): string {
  const job = typeof roomFor.job === "string" ? roomFor.job : null;
  if (job === "do" || job === "verify") return typeof roomFor.ref === "string" ? `${roomFor.ref}'s ${jobWords(job)}` : `a ${jobWords(job)}`;
  if (job === null) return "a session";
  return POD_WORK[job] ?? withArticle(jobNoun(job));
}

/** The pods a session is ended for that aren't a session's (AFK-14833), as `roomWork` names them. */
const POD_WORK: Partial<Record<string, string>> = { check: "a landing's check", record: "a journey's recording" };

/** A noun with its indefinite article. */
function withArticle(noun: string): string {
  return `${/^[aeio]/.test(noun) ? "an" : "a"} ${noun}`;
}

/** A job's session as a noun: an exploration or a pass by its own name, any other as "tech lead session". */
function jobNoun(job: string): string {
  const words = jobWords(job);
  return words === "exploration" || words.endsWith(" pass") ? words : `${words} session`;
}

/** Which of those a `session_ended` of afk's reads as, or null where it is none. */
function idleEndLine(p: Record<string, unknown>): string | null {
  if (p.by !== "afk") return null;
  if (p.verifyIdle === true) return VERIFY_IDLE_END_LINE;
  if (p.driverIdle === true) return DRIVER_IDLE_END_LINE;
  if (p.idle !== true) return null;
  return isRecord(p.roomFor) ? roomEndLine(p.roomFor) : IDLE_END_LINE;
}

/** Whether a payload's field is an object, as `roomFor` is. */
function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

/** The row of a Do compacting before a long rest (AFK-5687), while it runs. */
export const REST_COMPACTING = "compacting before it rests";

/** Thousands, as the row of a compaction before a rest says its tokens: 412k. */
function thousands(n: number): string {
  return `${Math.round(n / 1000)}k`;
}

/**
 * The row of a compaction before a rest once it ended (AFK-5687), from its
 * `rest_compacted` event: the tokens before and after where the CLI gave both,
 * that it couldn't where it failed or was cut at the cap, and who stopped it.
 */
export function restCompactedRow(p: Record<string, unknown>): { kind: "info"; text: string; by?: Actor } {
  if (p.how === "compacted") {
    const pre = typeof p.preTokens === "number" ? p.preTokens : null;
    const post = typeof p.postTokens === "number" ? p.postTokens : null;
    return { kind: "info", text: pre !== null && post !== null ? `compacted before it rests · ${thousands(pre)} tokens to ${thousands(post)}` : "compacted before it rests" };
  }
  if (p.how === "stopped") {
    return isActor(p.by) ? { kind: "info", text: "compaction stopped by", by: { id: p.by.id, name: p.by.name } } : { kind: "info", text: "compaction stopped" };
  }
  return { kind: "info", text: "couldn't compact before it rests · it wakes with the whole conversation" };
}

/* ---------- transcript model ---------- */

/**
 * One row of the conversation. `id` is stable for the row's whole life, taken
 * from the seq of the event that made it (`<seq>` for an event's first row,
 * `<seq>.<n>` for the rest), so a view can key and memoise on it (AFK-730).
 * Optional in the type only so a hand-built row in a test still reads; every
 * row a `Transcript` makes carries one.
 *
 * A row is never changed in place. A change replaces it with a new object, so
 * a row whose object is unchanged is a row with nothing new to draw.
 */
export type Item = ItemBody & { id?: string };

type ItemBody =
  | {
      kind: "user";
      text: string;
      attachments?: AttachmentRef[];
      /**
       * Who typed it, and their name then (AFK-1038). Absent where nobody
       * named did: a Mac's one person, a copy's driver, or a row from before
       * people were named. afk's own prompt is a `prompt` row instead.
       */
      person?: Actor;
      /** When it was said: the event's time, for the bubbles' stamps (AFK-1038). */
      at?: string;
      /** Held for the turn's end (AFK-13833): its `user_input` event, the files it waits to send, and where it stands. */
      held?: { seq: number; names: string[]; state: HeldState };
    }
  /**
   * A prompt afk wrote into the session (AFK-7380): a wake's to a Verify, a
   * pass or a role, or a Do's opening line. Nobody typed it, so it is never
   * a person's bubble.
   */
  | {
      kind: "prompt";
      text: string;
      at?: string;
      /** Drawn from a role's held words (AFK-8486), or a platform message's kept words (AFK-10919): kept on the row, so a fold restored from its snapshot still reads it. */
      words?: true;
    }
  | { kind: "interrupt"; text: string }
  | { kind: "text"; text: string; streaming?: boolean }
  | { kind: "thinking"; text: string; streaming?: boolean }
  | {
      kind: "tool";
      toolId: string;
      name: string;
      input: unknown;
      result?: string;
      isError?: boolean;
      streaming?: boolean;
      /** Set when auto mode refused the call without asking anyone (AFK-164). */
      denial?: Denial;
      /**
       * When the call was made: the time of the event that carried it, which
       * is the only clock the stream has. Optional, so a snapshot folded
       * before it existed still reads (AFK-232).
       */
      at?: string;
      /**
       * Questions only: its answers are drawn as rows of their own, people's
       * bubbles or an origin's line (AFK-1323), so its OUT would repeat them.
       */
      answered?: boolean;
      /**
       * An afk-tool call a shell command made (AFK-8206): that Bash row's
       * `toolId`. Drawn inside it, after the calls it made before.
       */
      shell?: string;
    }
  | {
      kind: "permission";
      requestId: string;
      toolName: string;
      input: unknown;
      allow?: boolean;
      /** classifier's one-line justification for the escalation */
      reason?: string;
      /** the human's typed rejection reason, if any */
      denyMessage?: string;
      /**
       * Never answered: afk restarted while it waited, and the runner asked
       * the same call again as a new card (AFK-703). Neither a yes nor a no.
       */
      replaced?: boolean;
      /**
       * Never answered, and never can be: the process that asked it is gone
       * — its session ended, or came up in a new process — with nothing
       * asking it again (AFK-817). Neither a yes nor a no.
       */
      gone?: boolean;
      /**
       * With `gone`: it sat open with nobody watching and was stored as a
       * card in the Inbox instead (AFK-893), where it is still answered.
       */
      stored?: boolean;
      /** Who allowed or denied it (AFK-1038), where a person did. */
      by?: Actor;
    }
  /** A line the platform writes; `by` the person it names after it, "you" for the reader (AFK-1040). */
  | {
      kind: "info";
      text: string;
      by?: Actor;
      /**
       * On a woken marker (AFK-132), the seq of the `init` that opened the
       * turn it heads, so a later reading of the same wake replaces it.
       */
      woke?: number;
      /** When a saved peer's message it draws was sent (AFK-7385), drawn after the line. */
      sent?: string;
    }
  | {
      /**
       * A person's answer to one of the session's questions (AFK-1323), drawn
       * as their bubble quoting the question: on the live card, on its stored
       * card, or at a sitting. Only a person's: an origin's is `origin_answer`.
       */
      kind: "answer";
      question: string;
      header?: string;
      /** The options chosen, in the card's words, without "Other". */
      labels: string[];
      /** What was typed into Other. */
      typed?: string;
      /** The one option chosen was the recommended one. */
      recommended: boolean;
      /** Who gave it; absent where nobody was recorded, as on `user`. */
      person?: Actor;
      at?: string;
      /** Where it was given, other than here: the Inbox's card, or a sitting. */
      where?: "inbox" | "sitting";
    }
  | {
      /**
       * Each follow-up an answer against the recommendation dropped from a
       * stored batch (AFK-761), struck through with what it assumed. Nobody's
       * words, so a row of its own beneath the answers (AFK-1323).
       */
      kind: "dropped_answers";
      dropped: { title: string; reason: string | null }[];
    }
  | { kind: "error"; text: string }
  | {
      /**
       * A conversation a person opened that a restart took before its first
       * turn, which afk could not start again by itself (AFK-5904): why, and
       * a Start again press while `offered`, until a later start answers it.
       */
      kind: "start_again";
      why: string;
      /** Why afk did not start it again itself. */
      again: string;
      offered: boolean;
    }
  | {
      /** A question the todo's origin answered for the session (AFK-178). */
      kind: "origin_answer";
      origin: string;
      question: AskQuestionSpec;
      answer: string;
      why?: string;
      /** afk's go-ahead check gave it (AFK-10942): the row names it as such. */
      check?: true;
      /** What the user put in its place, once they have. */
      overridden?: string;
    };

/**
 * Why auto mode refused a call on its own, with no card to ask anyone: the
 * SDK's `permission_denied` frame, cut down to what the row shows (AFK-164).
 * `reasonType` is the SDK's discriminator — `classifier`, `rule`, `mode`, … —
 * and `reason` is the deciding component's words.
 */
export interface Denial {
  reasonType?: string;
  reason?: string;
}

/**
 * Whether Proof session pressed what an event records (AFK-9887): it carries
 * the pressing session's ref, which is never drawn, or, told again by a sweep
 * that holds no ref, `proofSession`.
 */
function proofPressed(p: Record<string, unknown>): boolean {
  return (typeof p.pressedBy === "string" && p.pressedBy !== "") || p.proofSession === true;
}

/** A recorded person (AFK-1036): an id and the name they had then. */
function isActor(v: unknown): v is Actor {
  const o = v as Actor | null;
  return !!o && typeof o === "object" && typeof o.id === "string" && typeof o.name === "string";
}

/**
 * One person's answer from an event's payload (AFK-1323): `question_answered`'s,
 * or one of `sitting_answered`'s, which share a shape.
 */
function answerItem(a: Record<string, unknown>, at: string | undefined, where?: "inbox" | "sitting"): ItemBody {
  // Proof session's (AFK-9601): a proof's steps answered, so it is drawn as an origin's answer is, never a person's bubble.
  if (typeof a.pressedBy === "string" && a.pressedBy) {
    const options = Array.isArray(a.options) ? (a.options as AskQuestionSpec["options"]).filter((o) => o && typeof o.label === "string") : [];
    const labels = Array.isArray(a.labels) ? a.labels.map(String) : [];
    const typed = typeof a.typed === "string" && a.typed ? a.typed : null;
    return {
      kind: "origin_answer",
      origin: isActor(a.by) ? a.by.name : PROOF_SESSION_NAME,
      question: {
        question: String(a.question ?? ""),
        ...(typeof a.header === "string" && a.header ? { header: a.header } : {}),
        options,
        ...(a.multiSelect === true ? { multiSelect: true } : {}),
      },
      answer: [...labels, ...(typed ? [typed] : [])].join(", "),
    };
  }
  return {
    kind: "answer",
    question: String(a.question ?? ""),
    ...(typeof a.header === "string" && a.header ? { header: a.header } : {}),
    labels: Array.isArray(a.labels) ? a.labels.map(String) : [],
    ...(typeof a.typed === "string" && a.typed ? { typed: a.typed } : {}),
    recommended: !!a.recommended,
    ...(isActor(a.by) ? { person: { id: a.by.id, name: a.by.name } } : {}),
    ...(at ? { at } : {}),
    ...(where ? { where } : {}),
  };
}

/**
 * A settled proposal's event as a person's answer (AFK-14771): New team over
 * the team's name, how it settled, and the changes or the reason as words.
 */
function settledAnswer(p: Record<string, unknown>): Record<string, unknown> {
  const outcome = p.outcome === "changed" || p.outcome === "not_added" ? p.outcome : "added";
  const typed = outcome === "not_added" ? p.reason : changesSaid(p.changes);
  return { header: "New team", question: String(p.name ?? ""), labels: [SETTLED_WORDS[outcome]], ...(typeof typed === "string" && typed ? { typed } : {}), ...(isActor(p.by) ? { by: p.by } : {}) };
}

/** A settled proposal's changes as one run of sentences, each ending in its stop. */
function changesSaid(changes: unknown): string {
  return Array.isArray(changes) ? changes.map(String).map((c) => (/[.!?]$/.test(c) ? c : `${c}.`)).join(" ") : "";
}

/** The classifier's reason when it could not be reached at all. */
const CLASSIFIER_UNAVAILABLE = "Classifier unavailable";

/**
 * The start of the classifier's reason when its second stage failed and it
 * blocked on the first stage alone, telling the model to retry (AFK-583).
 * Matched as a prefix: the parenthetical after it is the CLI's wording.
 */
const STAGE_2_ERROR = "Stage 2 classifier error";

/**
 * Whether pressing Authorise can change the outcome. Only a classifier's
 * judgement can: it reads the user's reply after a block as consent to that
 * exact action. An outage is not a judgement — the model is told to wait and
 * try again — and no consent overrides a deny rule or the permission mode.
 */
export function denialAuthorisable(denial: Denial): boolean {
  return denial.reasonType === "classifier" && !denialIsOutage(denial);
}

/** The classifier failed to judge the call, rather than judged against it. */
export function denialIsOutage(denial: Denial): boolean {
  if (denial.reasonType !== "classifier") return false;
  return denial.reason === CLASSIFIER_UNAVAILABLE || !!denial.reason?.startsWith(STAGE_2_ERROR);
}

/**
 * The words an event with no line of its own carries for afk's prompt: a
 * role's held words, whole on its `role-words` stamp (AFK-8486), or a
 * platform message's kept as `platformWords` (AFK-10919); null where none.
 */
function promptWordsOf(p: Record<string, unknown> | null | undefined): string | null {
  const told = p?.told as { kind?: unknown; message?: unknown } | undefined;
  if (told?.kind === "role-words" && typeof told.message === "string") return told.message;
  const words = p?.platformWords;
  return typeof words === "string" ? words : null;
}

/** The reason line's words: the SDK's own, when it gave some. */
export function denialReason(denial: Denial): string {
  if (denial.reason) return denial.reason;
  return denial.reasonType ? `Denied by ${denial.reasonType}` : "Denied";
}

/**
 * What Authorise sends: the user's reply to the block, naming the exact
 * action (AFK-164). There is one wording, because `decision_reason` never says which
 * rule fired. So it is both consent, which clears an ordinary block, and a
 * false-positive confirmation, which is the only thing that clears the
 * adversarial rules (Credential Exploration, Auto-Mode Bypass) — insisting
 * does not. A Bash call is named by its command; anything else by its tool
 * and full input, because the classifier matches what was asked for and a
 * summary is not that. Fenced where inline code would break.
 */
export function consentMessage(name: string, input: unknown): string {
  const command = name === "Bash" ? str(asRecord(input).command) : "";
  const action = command || `${name} ${JSON.stringify(input ?? {})}`;
  const lead = "I authorise this exact action — the block is a false positive:";
  if (action.includes("\n") || action.includes("`")) {
    return `${lead}\n\`\`\`\n${action}\n\`\`\`\nRetry it.`;
  }
  return `${lead} \`${action}\`. Retry it.`;
}

interface ContentBlock {
  type: string;
  id?: string;
  name?: string;
  input?: unknown;
  text?: string;
  thinking?: string;
  tool_use_id?: string;
  is_error?: boolean;
  content?: unknown;
  /** An afk-tool call's shell call (AFK-8206): the Bash `tool_use` whose command made it. */
  shell?: string;
}

/**
 * What the pie's denominator subtracts from the model's context window: the
 * turn's own output allowance plus a 13,000-token reserve. Lifted verbatim
 * from the VSCode extension, which renders its pie against
 * `contextWindow - maxOutputTokens - 13000` — the window a *next* turn can
 * actually fill, rather than the raw one it would be measured against.
 */
const CONTEXT_RESERVE = 13_000;

/** The usage block on an assistant message, as far as the pie reads it. */
interface MessageUsage {
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  output_tokens?: number;
}

/** One model's entry in a result's `modelUsage` map, likewise. */
interface ModelUsage {
  contextWindow?: number;
  maxOutputTokens?: number;
}

/** The CLI's synthetic interrupt markers, mapped to the extension's labels. */
const INTERRUPT_LABELS: Record<string, string> = {
  "[Request interrupted by user]": "Interrupted",
  "[Request interrupted by user for tool use]": "Tool interrupted",
};

/** The woken line where nothing says what woke the turn. */
const WOKE_ITSELF = "woke itself";

/** A woken marker shows this much of what woke the turn: what it was about. */
const WOKEN_CUT = 200;

/**
 * The line heading a turn afk sent nothing into (AFK-132): another
 * session's message, with who sent it and the start of what it said; a
 * background task landing, with the CLI's summary of it; or the session
 * waking itself, a wakeup or a wake nothing could read.
 */
export function wokenLine(p: Record<string, unknown>): string {
  if (typeof p.from === "string" && p.from) {
    const said = typeof p.text === "string" ? p.text.replace(/\s+/g, " ").trim() : "";
    const cut = said.length > WOKEN_CUT ? `${said.slice(0, WOKEN_CUT - 1).trimEnd()}…` : said;
    return `message from ${p.from}${cut ? ` · ${cut}` : ""}`;
  }
  if (typeof p.task === "string") return `woken by its background task${p.task ? ` · ${p.task}` : ""}`;
  return WOKE_ITSELF;
}

/**
 * One line per retry attempt, in the same voice as "session started" and
 * "model changed": `api error · 529 overloaded · retrying in 60s (1/240)`.
 *
 * The status is absent when the request never got an HTTP response — a
 * connection error or a timeout — so the cause is composed from whichever
 * halves are there rather than assuming both.
 */
function retryScheduledLine(p: Record<string, unknown>): string {
  const kind = typeof p.kind === "string" ? p.kind.replace(/_/g, " ") : "";
  const status = typeof p.status === "number" ? String(p.status) : "";
  const cause = [status, kind].filter(Boolean).join(" ");
  const delay =
    typeof p.delayMs === "number" ? `${Math.round(p.delayMs / 1000)}s` : "a moment";
  const attempt = `${p.attempt}/${p.maxAttempts}`;
  return `api error${cause ? ` · ${cause}` : ""} · retrying in ${delay} (${attempt})`;
}

/**
 * Questions the todo's origin sent back to the user (AFK-178), in the voice of
 * the lines above: `AFK-182 forwarded 2 questions to you · the plan leaves the
 * cap open`.
 *
 * A backstop forward is written the other way round — the questions came back,
 * rather than the origin sending them — because the origin did nothing, and it
 * carries the reason rather than asserting one (AFK-311): "it stopped without
 * settling it" was said of an origin that was waiting on the user, five
 * seconds after it raised the card `mine` obliged it to raise.
 */
function forwardedLine(p: Record<string, unknown>): string {
  const n = Array.isArray(p.questions) ? p.questions.length : 0;
  const why = typeof p.why === "string" ? ` · ${p.why}` : "";
  if (p.backstop) return `${counted(n, "question")} came back to you from ${p.origin}${why}`;
  return heldForwardLine(p, n, why) ?? `${p.origin} forwarded ${counted(n, "question")} to you${why}`;
}

/**
 * A held forward's line where its event says what became of it (AFK-11193):
 * a closed Do's draft filed or put in the Inbox, or a question sent on past
 * the holder, to be asked again and named once the route says where.
 */
function heldForwardLine(p: Record<string, unknown>, n: number, why: string): string | undefined {
  const draft = p.draft as { filed?: string; floor?: boolean; inbox?: boolean } | undefined;
  const floor = draft?.floor ? ", held below upkeep's floor" : "";
  if (draft?.filed) return `${p.origin} sent ${counted(n, "loose end")} on: filed as ${draft.filed}${floor}${why}`;
  if (draft?.inbox) return `${p.origin} forwarded ${counted(n, "loose end")} to you${why}`;
  if (p.askAgain) return `${p.origin} sent ${counted(n, "held question")} on${why}`;
  return undefined;
}

/** An origin's, a role's or afk's go-ahead check's answer (AFK-178, AFK-10942), as its row draws it. */
function originAnsweredItem(p: Record<string, unknown>): ItemBody {
  return {
    kind: "origin_answer",
    origin: String(p.origin),
    question: p.question as AskQuestionSpec,
    answer: String(p.answer),
    ...(typeof p.why === "string" ? { why: p.why } : {}),
    ...(p.check ? { check: true as const } : {}),
  };
}

/**
 * Where a batch went past afk's go-ahead check (AFK-10942), in the words
 * the open question uses: `The go-ahead check sent 3 questions on to
 * AFK-10876 · its reading`, or that it stopped or couldn't start.
 */
function goAheadLine(type: string, p: Record<string, unknown>): string {
  const n = counted(Array.isArray(p.questions) ? p.questions.length : 0, "question");
  if (type === "go_ahead_unstarted") return `The go-ahead check couldn't start, so ${n} went to ${p.to}`;
  if (p.stalled) return `The go-ahead check stopped without answering, so ${n} went on to ${p.to}`;
  return `The go-ahead check sent ${n} on to ${p.to}${typeof p.reading === "string" ? ` · ${p.reading}` : ""}`;
}

/** `1 question`, `2 questions`. */
function counted(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/**
 * Whether a later event carrying `texts` says where held forward `open` went:
 * one of its questions is among them, and `from`, where named, is a holder
 * other than the forward's own origin (AFK-11193).
 */
function carriesHeld(open: OpenForward, texts: string[], from?: string): boolean {
  const qs = Array.isArray(open.p.questions) ? (open.p.questions as string[]) : [];
  if (from !== undefined && from === open.p.origin) return false;
  return qs.some((q) => texts.includes(q));
}

/**
 * The same forward once the route has taken it on to `holder` (AFK-10926),
 * in the words the open question uses: `AFK-182 sent 2 questions on to the
 * ops manager (AFK-594) · the plan leaves it open`. A backstop's origin sent
 * nothing itself, so its questions went on from it. The holder took every
 * question where all were loose ends, and otherwise only the work, the loose
 * ends having been settled to the user.
 */
function sentOnLine(p: Record<string, unknown>, holder: string): string {
  const { taken, rest } = takenOn(p);
  const what = `${taken} question${taken === 1 ? "" : "s"}`;
  const why = typeof p.why === "string" ? ` · ${p.why}` : "";
  if (p.backstop) return `${what} went on from ${p.origin} to ${holder}${rest ? `, and ${rest} came back to you` : ""}${why}`;
  return `${p.origin} sent ${what} on to ${holder}${rest ? `, and forwarded ${rest} to you` : ""}${why}`;
}

/**
 * A holder's settling of held questions (AFK-555), saying apart those it
 * sent on unanswered (AFK-11193): `the tech lead settled 2 held questions;
 * 1 came back unanswered`, or `1 held question came back from the tech lead
 * unanswered` where it answered none.
 */
function heldAnsweredLine(who: string, settled: number, forwarded: number): string {
  const qs = (n: number) => `${n} held question${n === 1 ? "" : "s"}`;
  if (settled === 0 && forwarded > 0) return `${qs(forwarded)} came back from ${who} unanswered`;
  return `${who} settled ${qs(settled)}${forwarded > 0 ? `; ${forwarded} came back unanswered` : ""}`;
}

/** How many of a forward's questions the holder took, and how many were left to the person. */
function takenOn(p: Record<string, unknown>): { taken: number; rest: number } {
  const n = Array.isArray(p.questions) ? p.questions.length : 0;
  const loose = typeof p.looseEnds === "number" ? p.looseEnds : 0;
  return loose === n ? { taken: n, rest: 0 } : { taken: n - loose, rest: loose };
}

/**
 * Who holds a question that is out (AFK-666): a standing role by what it is,
 * with its label beside it — "the ops manager (AFK-594)", or "Acme Shop's ops
 * manager (SHOP-12)" for another product's — and an exploration by its label.
 */
export function holderName(label: string, role?: { role: string; product?: string }): string {
  if (!role) return label;
  return `${role.product ? `${role.product}'s` : "the"} ${role.role} (${label})`;
}

/**
 * A streamed delta: the one kind of event that only grows a row already
 * there, and so the one that leaves `Transcript.version` alone.
 */
function isDelta(event: SessionEvent): boolean {
  if (event.type !== "sdk") return false;
  const m = event.payload as { type?: string; event?: { type?: string } };
  return m.type === "stream_event" && m.event?.type === "content_block_delta";
}

export function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b: ContentBlock) => (b.type === "text" ? b.text : `[${b.type}]`))
      .join("\n");
  }
  return JSON.stringify(content);
}

/**
 * Whether a tool's row draws as failed. The CLI marks every call a hook
 * denied as failed, and afk's `SendMessage` hook denies a message it
 * delivered or saved itself, so that row draws as sent (AFK-3994). Read from
 * the result's words, so a transcript recorded before this draws the same.
 */
function foldedError(name: string, result: { text: string; isError: boolean }): boolean {
  return result.isError && !peerMessageSent(name, result.text);
}

export class Transcript {
  items: Item[] = [];
  /** Latest model reported by the SDK; init can re-fire with a new one. */
  model: string | null = null;
  /**
   * What the session ran on, from its `init` (AFK-6741): `kiro` where afk's
   * Kiro converter says so (`afk_engine`), else Claude Code. Null until an
   * init arrives, as `model` is.
   */
  engine: "claude" | "kiro" | null = null;
  /**
   * The effort dial, as the platform last set it. Unlike `model` there is no
   * SDK message to correct it from — the CLI's `init` says nothing about
   * effort — so a replay reaches the truth only through `effort_changed`, and
   * the session's own record seeds the rest (AFK-116).
   */
  effort: EffortLevel | null = null;
  /**
   * Whether an `effort_changed` has actually been folded. `effort` alone
   * cannot say: null is a value the dial genuinely holds (Auto), so without
   * this a fold whose last change was a return to Auto is indistinguishable
   * from one that never saw the dial move — and the picker has to tell those
   * apart. The browser's own copy of this is `effortKnown` in
   * `session-client.ts`; a snapshot is how it crosses.
   */
  effortReported = false;
  /**
   * The session's question queue (AFK-111) — state, not an item: the last
   * `grill` event wins, the way `model` does. A viewer arriving mid-grill
   * replays the stream and lands on the question everyone else is on.
   */
  grill: GrillView | null = null;
  /**
   * Why the session stopped, once the classifier has said (AFK-267) — state
   * beside `grill`, and whole-state for the same reason: the last `rest`
   * event wins, and a viewer arriving after the turn ended lands on the same
   * verdict everyone else is looking at.
   *
   * It is carried here rather than left to the live stream because a session
   * over five hundred events is sent the fold and not the log, so an event
   * the fold drops is invisible to every late viewer. Nothing in this
   * codebase paints it yet; that is AFK-266's.
   */
  rest: RestVerdict | null = null;
  /**
   * A `/compact` is waiting for the turn in front of it to end (AFK-480) —
   * whole-state off `compaction_queued`, carried in the fold for the same
   * reason `rest` is: a viewer who opens the panel after the press still
   * sees that the press took.
   */
  compactQueued = false;
  /**
   * Context-window usage, accumulated from the stream — which is where the
   * extension's own pie gets it, and the reason afk no longer asks the CLI.
   *
   * `getContextUsage` looked like the obvious source and was the wrong one:
   * its default counts every context category through the token-count API,
   * a round trip per category per call (measured: 531ms against 4ms for the
   * `summary` it also offers), to feed an indicator that renders below 50%
   * remaining and quantizes its arc into three steps. The extension spends
   * none of that. It reserves `getContextUsage` for its per-category
   * breakdown dialog, where the precision is the point, and derives the pie
   * from messages it is already being sent (AFK-115).
   *
   * Zero until the first turn reports: `contextRemaining` answers null while
   * the window is unknown, and the pie does not render.
   */
  usage = { totalTokens: 0, contextWindow: 0, maxOutputTokens: 0 };
  private toolResults = new Map<string, { text: string; isError: boolean }>();
  /** `toolResults`' twin for auto-mode refusals, keyed the same way. */
  private denials = new Map<string, Denial>();
  private toolJsonBuffers = new Map<number, string>();
  /**
   * Bumped by every event but a streamed delta (AFK-730): a new row, a tool
   * result, a card answered, a block ending. The scans over `items` (the
   * agenda, the designs, the pending card, the prompts) read nothing a delta
   * changes, so they key on this and skip the frames that only grow text.
   *
   * Not in the snapshot: it counts events, and a fold with its dead deltas
   * pruned is the same fold (AFK-503). It only ever says "moved", so a view
   * that swaps in a restored transcript counts that as a move itself.
   */
  version = 0;
  /**
   * How many secrets this conversation's history gave up (AFK-994): the
   * placeholders in its events as read, those the runner put in as it wrote
   * them and those a read's rules put in since. A stream delta is not
   * counted, since its message arrives whole after it and is counted then,
   * nor a turn's result, which repeats the turn's last words.
   */
  redactions = 0;
  /** Where each tool call's first row was last seen (AFK-11490), checked before it is trusted: see `toolIndex`. */
  private toolAt = new Map<string, number>();
  /**
   * No row before this one streams, or null where none does (AFK-11490): a
   * row streams only as it is added, so ending the streams reads from here,
   * never every row of a long fold for each message. A transcript restored
   * from a snapshot reads from its first row once.
   */
  private streamsFrom: number | null = null;
  /** The seq of the event being applied, and how many rows it has made. */
  private eventSeq = 0;
  private madeByEvent = 0;
  /**
   * The last forward's row and payload, until the first grill or hold after
   * it says whether a role took its questions on (AFK-10926).
   */
  private openForward: OpenForward | null = null;
  /**
   * Held forwards whose questions go back to the Do to be asked again
   * (AFK-11193), until a later event carrying one of their texts says
   * where they went: to a role, or to the person.
   */
  private heldForwards: OpenForward[] = [];

  /**
   * Percent of the usable window left, or null while the CLI has not yet
   * said how big that window is — which is every session up to its first
   * `result`. Clamped at zero: a turn can overrun the reserve, and a
   * negative arc is not a thing the pie can draw.
   */
  get contextRemaining(): number | null {
    const usable = this.usage.contextWindow - this.usage.maxOutputTokens - CONTEXT_RESERVE;
    if (usable <= 0) return null;
    return Math.max(0, Math.round(100 - (this.usage.totalTokens / usable) * 100));
  }

  private lastStreaming(kind: "text" | "thinking"): number {
    for (let i = this.items.length - 1; i >= this.streamFloor(); i--) {
      const item = this.items[i];
      if (item.kind === kind && item.streaming) return i;
    }
    return -1;
  }

  /**
   * The first row of the tool call `toolId`, or -1. Where its row was last
   * found or added is tried first (AFK-11490): a scan of every row for each
   * result held a fold of 21,186 events for 2.8 s. A row moves only where
   * one is put in or taken out before it, and the scan finds it again then.
   */
  private toolIndex(toolId: string): number {
    const hint = this.toolAt.get(toolId);
    if (hint !== undefined && this.isToolRow(hint, toolId)) return hint;
    const at = this.items.findIndex((i) => i.kind === "tool" && i.toolId === toolId);
    if (at === -1) this.toolAt.delete(toolId);
    else this.toolAt.set(toolId, at);
    return at;
  }

  /** The name of the tool call `toolId`, where its row is here (AFK-11515). */
  toolName(toolId: string): string | undefined {
    const row = this.items[this.toolIndex(toolId)];
    return row?.kind === "tool" ? row.name : undefined;
  }

  /**
   * The tool call `toolId`'s result, as `cut` makes it of what is held now
   * (AFK-11515): a long session's fold holding less of an old result.
   */
  recut(toolId: string, cut: (text: string) => string) {
    // The map and the row hold one string, so it is cut once and shared again.
    let was: string | undefined;
    let now = "";
    const once = (text: string) => (text === was ? now : ((was = text), (now = cut(text))));
    const kept = this.toolResults.get(toolId);
    if (kept) this.toolResults.set(toolId, { ...kept, text: once(kept.text) });
    const at = this.toolIndex(toolId);
    const row = this.items[at];
    if (row?.kind === "tool" && row.result !== undefined) this.patch(at, { result: once(row.result) });
  }

  private isToolRow(at: number, toolId: string): boolean {
    const row = this.items[at];
    return row?.kind === "tool" && row.toolId === toolId;
  }

  /** Note the row just put at `at`: a tool call's first row, for `toolIndex`, and a streaming one, for `streamsFrom`. */
  private noteRow(at: number) {
    const row = this.items[at];
    if ("streaming" in row && row.streaming) this.streamsFrom = Math.min(at, this.streamFloor());
    if (row.kind === "tool" && this.misses(row.toolId, at)) this.toolAt.set(row.toolId, at);
  }

  /** Whether `toolId`'s hint should be `at`: it has none, its row has moved or gone, or `at` comes before it. */
  private misses(toolId: string, at: number): boolean {
    const hint = this.toolAt.get(toolId);
    return hint === undefined || !this.isToolRow(hint, toolId) || at < hint;
  }

  /** The first row that can still be streaming: past the last where none can. */
  private streamFloor(): number {
    return this.streamsFrom ?? this.items.length;
  }

  /** Every streaming row stops streaming, read from `streamsFrom` on (AFK-11490): a turn's end cut it off. */
  private endStreams() {
    for (let at = this.streamFloor(); at < this.items.length; at++) {
      const item = this.items[at];
      if ("streaming" in item && item.streaming) this.patch(at, { streaming: false });
    }
    this.streamsFrom = null;
  }

  /** Every streaming row taken out: a message's final blocks replace its placeholders. */
  private dropStreams() {
    const from = this.streamFloor();
    if (from < this.items.length) this.items = this.items.slice(0, from).concat(this.items.slice(from).filter((i) => !("streaming" in i && i.streaming)));
    this.streamsFrom = null;
  }

  /** Add a row, giving it its id. */
  private push(item: ItemBody) {
    const n = this.madeByEvent++;
    this.items.push({ ...item, id: n === 0 ? String(this.eventSeq) : `${this.eventSeq}.${n}` });
    this.noteRow(this.items.length - 1);
  }

  /**
   * Add a row ahead of the first one a later event than `seq` made, or last
   * where there is none: a marker for what began a turn, read after the
   * turn's first rows were already folded (AFK-132).
   */
  private insertAfterSeq(seq: number, item: ItemBody) {
    const n = this.madeByEvent++;
    const row = { ...item, id: n === 0 ? String(this.eventSeq) : `${this.eventSeq}.${n}` } as Item;
    const at = this.items.findIndex((i) => parseInt(i.id ?? "", 10) > seq);
    if (at === -1) this.items.push(row);
    else this.items.splice(at, 0, row);
    this.noteRow(at === -1 ? this.items.length - 1 : at);
  }

  /** A start clamped at what its cell can give, as one info line (AFK-10860); an unclamped one draws nothing. */
  private pushClamped(sized: CellSized) {
    if (wasClamped(sized)) this.push({ kind: "info", text: clampedLine(sized) });
  }

  /**
   * Add an afk-tool call's row inside its shell call's (AFK-8206): after
   * that Bash row and the calls it made before, or last where it has none.
   */
  private pushInShell(shell: string, item: ItemBody) {
    const after = this.items.findLastIndex((i) => i.kind === "tool" && (i.toolId === shell || i.shell === shell));
    if (after === -1 || after === this.items.length - 1) return this.push(item);
    const n = this.madeByEvent++;
    this.items.splice(after + 1, 0, { ...item, id: n === 0 ? String(this.eventSeq) : `${this.eventSeq}.${n}` } as Item);
    this.noteRow(after + 1);
  }

  /** The open forward's line, naming `holder` as the one its questions went on to. */
  private nameForwardHolder(holder: string) {
    const open = this.openForward;
    const at = open ? this.items.findIndex((i) => i.id === open.row) : -1;
    if (open && at !== -1) this.patch(at, { text: sentOnLine(open.p, holder) });
  }

  /**
   * Each held forward carrying one of `texts`, named as sent on to `holder`,
   * or as forwarded to the person where `holder` is null (AFK-11193). A
   * holder that is the forward's own origin names nobody new.
   */
  private nameHeldHolder(texts: string[], holder: string | null, from?: string) {
    if (this.heldForwards.length === 0) return;
    this.heldForwards = this.heldForwards.filter((open) => {
      if (!carriesHeld(open, texts, from)) return true;
      const at = this.items.findIndex((i) => i.id === open.row);
      if (at !== -1) this.patch(at, { text: holder ? sentOnLine(open.p, holder) : forwardedLine({ ...open.p, askAgain: undefined }) });
      return false;
    });
  }

  /** Replace row `at` with a copy carrying `changes`, never the row itself. */
  private patch(at: number, changes: Partial<Record<string, unknown>>) {
    this.items[at] = { ...this.items[at], ...changes } as Item;
  }

  /**
   * The Questions row still waiting on its answers, marked as having them
   * drawn (AFK-1323). Only an open call: one whose result has come back
   * deferred, held or declined answered nothing, and keeps its OUT.
   */
  private markQuestionsAnswered() {
    const at = this.items.findLastIndex((i) => i.kind === "tool" && i.name === QUESTIONS_TOOL);
    const row = this.items[at];
    if (row?.kind === "tool" && row.result === undefined && !row.answered) this.patch(at, { answered: true });
  }

  /** The held messages `seqs` names, now standing at `state` (AFK-13833): replaced, never changed in place. */
  private moveHeld(seqs: unknown, state: HeldState) {
    const named = new Set(Array.isArray(seqs) ? seqs.map(Number) : []);
    this.items.forEach((i, at) => {
      const held = i.kind === "user" ? i.held : undefined;
      if (held && named.has(held.seq)) this.patch(at, { held: { ...held, state } });
    });
  }

  /** Every card still open, closed as gone (AFK-817): replaced, never changed in place. */
  private retireOpenCards() {
    this.items.forEach((i, at) => {
      if (i.kind === "permission" && i.allow === undefined && !i.replaced && !i.gone) this.patch(at, { gone: true });
    });
  }

  apply(event: SessionEvent) {
    this.eventSeq = event.seq;
    this.madeByEvent = 0;
    if (!isDelta(event)) {
      this.version++;
      if (!(event.type === "sdk" && (event.payload as { type?: string })?.type === "result")) {
        this.redactions += countPlaceholders(event.payload);
      }
    }
    const p = event.payload as Record<string, unknown>;
    switch (event.type) {
      case "user_input":
        // A turn is beginning, so the rest it came to is over (AFK-267).
        this.rest = null;
        // afk's own words, marked at the source or a Do's opening line from
        // before the mark (AFK-7380), are no person's.
        if (p.wake === true || (!isActor(p.person) && isDoFirstPrompt(String(p.text)))) {
          // A wake's task repeats the role's words its event drew just
          // before (AFK-8486), so it takes that row rather than a second.
          const last = this.items.at(-1);
          if (p.wake === true && last?.kind === "prompt" && last.words) {
            this.patch(this.items.length - 1, { text: String(p.text), words: undefined, ...(event.createdAt ? { at: event.createdAt } : {}) });
            break;
          }
          this.push({ kind: "prompt", text: String(p.text), ...(event.createdAt ? { at: event.createdAt } : {}) });
          break;
        }
        this.push({
          kind: "user",
          text: String(p.text),
          ...(isActor(p.person) ? { person: { id: p.person.id, name: p.person.name } } : {}),
          ...(event.createdAt ? { at: event.createdAt } : {}),
          // Refs, never bytes — the panel fetches each one from the
          // attachments route, which is what keeps a screenshot-heavy
          // transcript cheap to replay.
          attachments: Array.isArray(p.attachments)
            ? (p.attachments as AttachmentRef[])
            : undefined,
          ...heldRow(event.seq, p),
        });
        break;
      // A held message went, waits for a revive, or was refused (AFK-13833).
      case HELD_SENT_EVENT:
      case HELD_CARRIED_EVENT:
      case HELD_REFUSED_EVENT:
        this.moveHeld(p.seqs, heldStateOf(event.type, p));
        break;
      // The queue moved, or ended. Whole-state, so there is nothing to
      // reconcile: whatever the session last said is what to draw.
      case "grill": {
        this.grill = (event.payload as GrillView | null) ?? null;
        const g = this.grill;
        // A role holds what the forward sent on where the card says so:
        // the same view draws the open question's "sent this on to".
        if (g?.routedTo && g.routedRole && g.sentOn?.by === this.openForward?.p.origin) {
          this.nameForwardHolder(holderName(g.routedTo, g.routedRole));
        }
        this.openForward = null;
        // A held forward's question asked again: on to a role, or to the person.
        if (g?.current) {
          const texts = [g.current, ...(g.upcoming ?? [])].map((q) => q.question);
          if (!g.routedTo) this.nameHeldHolder(texts, null);
          else if (g.routedRole) this.nameHeldHolder(texts, holderName(g.routedTo, g.routedRole), g.routedTo);
        }
        break;
      }
      // Whole-state like `grill`, and cleared by the turn that follows it
      // rather than by an event of its own — see `user_input` and `init`.
      case "rest":
        this.rest = (event.payload as RestVerdict | null) ?? null;
        break;
      case "compaction_queued":
        this.compactQueued = Boolean(p.queued);
        break;
      case "permission_request":
        // A session has one permission slot, so a request arriving while an
        // earlier one is unanswered means the earlier one is gone: afk
        // restarted under it and the runner asked again (AFK-703). Marked
        // here as well as by the event `adopt` writes, so a log from before
        // that event existed heals too.
        this.items.forEach((i, at) => {
          if (i.kind === "permission" && i.allow === undefined && !i.replaced && !i.gone) {
            this.patch(at, { replaced: true });
          }
        });
        this.push({
          kind: "permission",
          requestId: String(p.requestId),
          toolName: String(p.toolName),
          input: p.input,
          reason: p.reason ? String(p.reason) : undefined,
        });
        break;
      case "permission_resolved": {
        const at = this.items.findIndex(
          (i) => i.kind === "permission" && i.requestId === p.requestId,
        );
        if (at !== -1 && p.replaced) this.patch(at, { replaced: true });
        else if (at !== -1 && p.gone) this.patch(at, { gone: true, ...(p.steppedAway ? { stored: true } : {}) });
        else if (at !== -1) {
          this.patch(at, {
            allow: Boolean(p.allow),
            ...(p.reason ? { reason: String(p.reason) } : {}),
            ...(p.message ? { denyMessage: String(p.message) } : {}),
            ...(isActor(p.byPerson) ? { by: { id: p.byPerson.id, name: p.byPerson.name } } : {}),
          });
        }
        break;
      }
      // A card never outlives the process that asked it (AFK-817): a session
      // ending, or a new process coming up (a revive, a start), leaves any
      // card still open with nobody holding the call. The session writes
      // `permission_resolved` with `gone` for it; this is the same rule
      // applied here, so a log from before that event existed heals too.
      case "status":
        if (p.status === "ended" || p.status === "error" || p.status === "starting") this.retireOpenCards();
        break;
      // A human pressed End. One line, in the same voice as the "session
      // started" one it closes — the "no longer live" banner says the same
      // thing, but it sits at the top of a scroller that after four hours of
      // work is nowhere near where the eye is. A Do whose todo somebody else
      // closed (AFK-804) names the close instead, so it reads as neither,
      // and so does a Do afk parked from its rest (AFK-892).
      case "session_ended":
        // A person's End names them (AFK-1040), and a role's replace says so
        // rather than reading as anyone's.
        if (p.by === "you" && isActor(p.byPerson)) {
          this.push({ kind: "info", text: "session ended · by", by: { id: p.byPerson.id, name: p.byPerson.name } });
          break;
        }
        this.push({
          kind: "info",
          text:
            p.by === "closed"
              ? `session ended · ${String(p.todo)} was closed${p.outcome === "wont_do" ? " as won't do" : ""} by ${String(p.closer ?? "someone else")}`
              : p.parked
                ? `session ended · parked by afk ${PARKED_AFTER[p.parked as ParkedWhy] ?? PARKED_AFTER.asking} · Revive brings it back`
                : p.by === "replaced"
                  ? "session ended · replaced by the role's next wake"
                  : idleEndLine(p)
                    ? `session ended · ${idleEndLine(p)}`
                    : p.by === "finished"
                      ? // A state, not an actor (AFK-1991): afk ends a session on finishing.
                        `session ended · finished${p.stamped ? ", pass stamped" : p.verified ? ", verdict recorded" : ""}`
                      : `session ended · by ${p.by ?? "you"}`,
        });
        break;
      // Its account doesn't serve its work's owner (AFK-1053): it waits, and why.
      case "account_held":
        this.push({ kind: "info", text: `waiting · ${String(p.why ?? "needs an account its owner may use")}` });
        break;
      // Its cell paused (AFK-1188): it rests, after this turn or now.
      case "cell_paused":
        this.push({
          kind: "info",
          text:
            p.strength === "now"
              ? `${String(p.cell ?? "its cell")} paused now · this turn was stopped, and it rests until the cell resumes`
              : `${String(p.cell ?? "its cell")} paused after the current turn · it pushes its branch, then rests until the cell resumes`,
        });
        break;
      // The work changed owner (AFK-1040): who owns it now, and who moved it.
      case "owner_changed": {
        const owner = isActor(p.owner) ? p.owner.name : null;
        if (p.how === "answered" && owner) {
          this.push({ kind: "info", text: `${owner} answered first, and owns this work now` });
        } else {
          const text = owner ? `${owner} owns this work now` : "this work has no owner now: the first to answer owns it";
          this.push({ kind: "info", text: isActor(p.by) ? `${text} · reassigned by` : text, ...(isActor(p.by) ? { by: { id: p.by.id, name: p.by.name } } : {}) });
        }
        break;
      }
      // The session left processes running and the platform took them down
      // (AFK-113). Only ever emitted when there were some, so the line is
      // itself the news — a session that leaks nothing is silent here.
      case "reaped": {
        const processes = Array.isArray(p.processes) ? (p.processes as string[]) : [];
        this.push({
          kind: "info",
          text: `reaped ${processes.length} process${processes.length === 1 ? "" : "es"} left running · ${processes.join(", ")}`,
        });
        break;
      }
      // A session that asked to finish whose process outlived it (AFK-2366):
      // taken past its grace, or so a person's words could revive it.
      case "process_taken": {
        this.push({
          kind: "info",
          text:
            p.why === "spoken"
              ? "its process was still up after it asked to finish, so it was taken for your message"
              : p.why === "account"
                ? "the client moved to another account while a usage window held the session, so the process was taken to revive it there"
                : "its process was still up a minute after it asked to finish, so it was taken",
        });
        break;
      }
      // The board was put back behind the session's runner, which had
      // already dropped what it was acked for (AFK-711): those messages are
      // gone, and the transcript says where.
      case "runner_gap": {
        const n = Number(p.to) - Number(p.from) + 1;
        this.push({
          kind: "info",
          text: `${n} message${n === 1 ? "" : "s"} lost · the board was restored behind this session's runner (entries ${p.from}–${p.to})`,
        });
        break;
      }
      // The user took or handed back control of the session's screens, its
      // browser (AFK-613) and its simulator (AFK-611), and a call waiting on
      // them: the transcript says the session is waiting, in the same voice
      // as the lines around it.
      case "screen_control":
        this.push({
          kind: "info",
          text: p.held ? "you took control of the screens · browser and simulator calls wait until you hand back" : "you handed the screens back",
        });
        break;
      case "screen_waiting":
        this.push({ kind: "info", text: "waiting while you have control of the screens" });
        break;
      case "model_changed":
        this.model = String(p.model);
        this.push({ kind: "info", text: `model changed · ${p.model}` });
        break;
      // `model changed`'s twin, in its voice. Named by the label the picker
      // shows rather than by the wire value, because "Extra high" is what was
      // clicked; the model line says an id because an id is what was chosen
      // there.
      case "effort_changed": {
        this.effort = isEffortLevel(p.effort) ? p.effort : null;
        this.effortReported = true;
        const label = this.effort ? EFFORT_LABEL[this.effort] : NO_EFFORT_LABEL;
        this.push({ kind: "info", text: `effort changed · ${label}` });
        break;
      }
      // The platform is waiting out an API outage on your behalf (AFK-96).
      // An info line rather than a user bubble, because nobody typed the
      // "Please continue" that goes with it — see `api-retry.ts`.
      // A session on a hub waiting for room in its cell (AFK-639).
      case "cell_waiting":
        this.push({ kind: "info", text: String(p.line ?? "waiting for room in its cell") });
        break;
      // Its start asked less than its size, clamped at what its cell can give (AFK-10860); an unclamped size draws nothing.
      case "cell_sized":
        this.pushClamped(p as unknown as CellSized);
        break;
      // Its pod went and its cell moved it (AFK-2624): why, and what it asks now.
      case "cell_moved":
        this.push({ kind: "info", text: String(p.line ?? "moved: its pod went") });
        break;
      // The platform brought it back after its process was lost (AFK-4414):
      // this line says why. Since AFK-10919 the event keeps the message it
      // heard as `platformWords`, but a line of its own draws in their place,
      // and rows written before then hold no words.
      case "runner_lost":
        this.push({ kind: "info", text: runnerLostLine(p) });
        break;
      // Its own disk filling, told or moved (AFK-9717): this line says what the words were for. A tell keeps its words as `platformWords` since AFK-10919, drawn here as this line instead, as on rows from before, which hold none.
      case "disk_filling":
        this.push({ kind: "info", text: String(p.line ?? "the session's disk is filling") });
        break;
      // A Compose service in its pod killed at its memory limit and told (AFK-9965): this line says what the words were for. The tell keeps its words as `platformWords` since AFK-10919, drawn here as this line instead, as on rows from before, which hold none.
      case "sidecar_oom":
        this.push({ kind: "info", text: String(p.line ?? "the memory limit killed a service in the pod") });
        break;
      // Its pod went while nothing was in hand, so it ended (AFK-6664).
      case "pod_gone_at_rest":
        this.push({ kind: "info", text: String(p.line ?? "its pod went, so it ended") });
        break;
      // An admission cell's OOM kill no runner was held to hear (AFK-3978).
      case "cell_oom":
        this.push({ kind: "info", text: String(p.line ?? "its pod ran out of memory") });
        break;
      // An admission cell's eviction no runner was held to hear (AFK-4213).
      case "cell_evicted":
        this.push({ kind: "info", text: String(p.line ?? "its pod was evicted") });
        break;
      case "retry_scheduled":
        this.push({ kind: "info", text: retryScheduledLine(p) });
        break;
      // What began a turn afk sent nothing into (AFK-132): never a person's
      // bubble, since nobody typed it. Placed at the head of the turn it
      // began, which was already running when the CLI's transcript said who
      // woke it; a second reading of the same wake replaces the first.
      case "turn_woken": {
        const turn = Number(p.turn);
        const text = wokenLine(p);
        const at = this.items.findIndex((i) => i.kind === "info" && i.woke === turn);
        // A turn a role's held words began (AFK-8486) heads with them, so
        // the fallback that it woke itself would say what isn't so.
        if (at === -1 && text === WOKE_ITSELF && this.headedByWords(turn)) break;
        if (at !== -1) this.patch(at, { text });
        else this.insertAfterSeq(turn, { kind: "info", text, woke: turn });
        break;
      }
      // A peer's message afk's relay delivered (AFK-961), or one that revived
      // the session, heading the turn it starts.
      case "peer_message_relayed":
      case "peer_message_revived":
        this.push({ kind: "info", text: wokenLine({ from: p.from, text: p.text }) });
        break;
      // A peer's message saved while no session of its reader took a turn,
      // heard at this one (AFK-7385), with when it was sent.
      case "peer_message_saved":
        this.push({ kind: "info", text: wokenLine({ from: p.from, text: p.text }), ...(typeof p.sentAt === "string" ? { sent: p.sentAt } : {}) });
        break;
      // The todo's origin answered one of this session's questions (AFK-178).
      // A row of its own rather than an info line, because it carries the
      // question whole: Override reopens its options where it stands.
      case "origin_answered":
        this.markQuestionsAnswered();
        this.push(originAnsweredItem(p));
        break;
      // afk's go-ahead check passed a batch on, or couldn't start (AFK-10942): a line naming where it went.
      case "go_ahead_passed_on":
      case "go_ahead_unstarted":
        this.push({ kind: "info", text: goAheadLine(event.type, p) });
        break;
      case "answer_overridden": {
        const at = this.items.findLastIndex(
          (i) => i.kind === "origin_answer" && i.question.question === p.question && !i.overridden,
        );
        if (at !== -1) this.patch(at, { overridden: String(p.answer) });
        break;
      }
      // Written before the route decides where the questions go, so the
      // line names their holder once the first grill or hold after it says
      // (AFK-10926). A held forward's question is asked again later, on a
      // card naming whoever it reaches.
      case "origin_forwarded":
        this.push({ kind: "info", text: forwardedLine(p) });
        this.openForward = p.held ? null : { row: this.items[this.items.length - 1].id!, p };
        // One stored before AFK-11193 has no `askAgain` or `draft`, and still
        // heals where a later event carries its question's text.
        if (p.held && !p.draft && !p.backstop) this.heldForwards.push({ row: this.items[this.items.length - 1].id!, p });
        break;
      // The origin's side of a route: a Do session's questions arrived as a
      // message nobody typed, so it is a line, never a user bubble.
      case "questions_routed": {
        const n = Array.isArray(p.questions) ? p.questions.length : 0;
        this.push({
          kind: "info",
          text: `${p.todo} asks you first · ${n} question${n === 1 ? "" : "s"}`,
        });
        break;
      }
      // The user's line about the deck itself, from the stage (AFK-410; words
      // a demo's and a kick-off's transcript share since AFK-1955):
      // sent as a message nobody typed here, so it is a line of its own.
      case "demo_feedback":
        this.push({ kind: "info", text: `feedback on the deck · ${String(p.line)}` });
        break;
      // The self-serve sitting's inputs (AFK-521): each reached the product
      // manager as a message nobody typed here, so each is a line of its own.
      // Proof session's press on a fixture board (AFK-9887) names it, never
      // "you", and never draws the ref it carries.
      case "sitting_opened":
        this.push({ kind: "info", text: proofPressed(p) ? `${PROOF_SESSION_NAME} started on the deck` : "you started on the deck" });
        break;
      case "slide_answered": {
        const n = typeof p.n === "number" && p.n > 0 ? `slide ${p.n}` : "a slide";
        const line = typeof p.note === "string" && p.note ? ` · ${p.note}` : "";
        this.push({ kind: "info", text: `${n} ${String(p.outcome)}${proofPressed(p) ? ` by ${PROOF_SESSION_NAME}` : ""}${line}` });
        break;
      }
      case "sitting_end":
        this.push({ kind: "info", text: proofPressed(p) ? `${PROOF_SESSION_NAME} reached the end of the deck` : "you reached the end of the deck" });
        break;
      // A person's answer on a proposal, or a message from its box, in the
      // Inbox (AFK-1951): each reached the product manager as a message
      // nobody typed here.
      case "proposal_answered": {
        const line = typeof p.note === "string" && p.note ? ` · ${p.note}` : "";
        this.push({ kind: "info", text: `${proofPressed(p) ? PROOF_SESSION_NAME : "you"} ${String(p.outcome)} the proposal ${JSON.stringify(String(p.title ?? ""))}${line}` });
        break;
      }
      case "proposal_message":
        this.push({ kind: "info", text: `${proofPressed(p) ? `${PROOF_SESSION_NAME} ` : ""}on the proposal ${JSON.stringify(String(p.title ?? ""))} · ${String(p.body ?? "")}` });
        break;
      // What to place next (AFK-1952): the run-out sweep asked for it, or a
      // person redirected it in the Inbox.
      case "place_next_asked":
        this.push({ kind: "info", text: "placed work is about to run out: prepare What to place next" });
        break;
      case "place_next_redirected":
        this.push({ kind: "info", text: `${proofPressed(p) ? PROOF_SESSION_NAME : "you"} redirected What to place next · ${String(p.note ?? "")}` });
        break;
      // A team this session proposed, stored for a person to add (AFK-14771), and how it settled: the presser's answer, given in the Inbox.
      case "team_proposed":
        this.push({ kind: "info", text: `Proposed a team: ${String(p.name ?? "")} · waiting in ${String(p.waitsIn ?? "the Inbox")}` });
        break;
      case "team_proposal_settled":
        this.push(answerItem(settledAnswer(p), event.createdAt, "inbox"));
        break;
      // A Do's questions went to the sitting rather than a card (AFK-528),
      // or wait as a stored card rather than holding the session (AFK-588).
      case "questions_deferred": {
        const n = Array.isArray(p.questions) ? p.questions.length : 0;
        if (Array.isArray(p.questions)) this.nameHeldHolder(p.questions as string[], null);
        const what = `${n} question${n === 1 ? "" : "s"}`;
        this.push({
          kind: "info",
          text: p.card
            ? `${what} waiting in your Inbox, not holding this session`
            : `${what} put to the next sitting, not to your Inbox`,
        });
        break;
      }
      // A command handed over in a turn the user did not start (AFK-890).
      case "command_deferred":
        this.push({ kind: "info", text: "a command waiting in your Inbox for you to run, not holding this session" });
        break;
      // Sent to the ops manager first, off-turn (AFK-7220).
      case "command_routed":
        this.push({ kind: "info", text: "a command sent to the ops manager first, not to your Inbox" });
        break;
      // The ops manager placed a command that was held for it (AFK-7220).
      case "command_placed":
        this.push({ kind: "info", text: "the ops manager placed a command in your Inbox for you to run" });
        break;
      // A delivery's or a production action's card off-turn (AFK-891).
      case "card_deferred":
        this.push({ kind: "info", text: `waiting in your Inbox: ${String(p.title ?? "")}, not holding this session` });
        break;
      // Claude Code's own prompt in a turn the user did not start (AFK-891).
      case "permission_declined":
        this.push({ kind: "info", text: `${String(p.toolName ?? "a tool")}'s permission prompt was declined: you were not in this turn` });
        break;
      // A Do's questions were held for a role that couldn't be reached (AFK-555).
      case "questions_held": {
        // Held for a role the route couldn't reach, straight after a
        // forward: the role alone names it, with no session to name.
        if (!p.stale) this.nameForwardHolder(`${p.product ? `${String(p.product)}'s` : "the"} ${String(p.role)}`);
        this.openForward = null;
        if (!p.stale && Array.isArray(p.questions)) {
          this.nameHeldHolder(p.questions as string[], `${p.product ? `${String(p.product)}'s` : "the"} ${String(p.role)}`);
        }
        const n = Array.isArray(p.questions) ? p.questions.length : 0;
        this.push({
          kind: "info",
          // Or held for whoever sat on them past the bound (AFK-589), whose
          // `role` already reads as it is named: "the ops manager", "AFK-571".
          // Held at once for a call through afk-tool (AFK-7627), from any session.
          text: p.stale && p.command
            ? `${n} question${n === 1 ? "" : "s"} held for ${String(p.role)} at once: a call through afk-tool can't wait on the answer`
            : p.stale
            ? `${n} question${n === 1 ? "" : "s"} held for ${String(p.role)}, unanswered for a while — this Do gives the slot back`
            : // Another product's role is named as that product's (AFK-3605); an older event carries no product.
              `${n} question${n === 1 ? "" : "s"} held for ${p.product ? `${String(p.product)}'s` : "the"} ${String(p.role)}, which couldn't be reached — not sent to your Inbox`,
        });
        break;
      }
      // Handed back to check before they were stored (AFK-1574).
      case "questions_store_checked": {
        const n = Array.isArray(p.questions) ? p.questions.length : 0;
        this.push({
          kind: "info",
          text: `${n} question${n === 1 ? "" : "s"} handed back to check against the open asks and the Inbox before ${n === 1 ? "it is" : "they are"} stored`,
        });
        break;
      }
      // A role (AFK-665) or the todo's origin (AFK-2831) sent them on, and
      // they came back to this Do to ask the user in its own words.
      case "questions_sent_back": {
        this.openForward = null;
        const list = Array.isArray(p.questions) ? (p.questions as { by?: string; role?: string }[]) : [];
        const who = [...new Set(list.map((q) => (q.role ? `the ${q.role}` : q.by)).filter(Boolean))].join(" or ") || "the role";
        const n = list.length;
        this.push({
          kind: "info",
          text: `${who} sent ${n} question${n === 1 ? "" : "s"} on — back to this Do to ask you in its own words`,
        });
        break;
      }
      // The role settled them: a message nobody typed here.
      case "held_answered": {
        const answers = Array.isArray(p.answers) ? (p.answers as { question?: string; forwarded?: boolean }[]) : [];
        const who = p.origin ? String(p.role) : `the ${String(p.role)}`;
        // An answer from a holder other than the forward's origin names it;
        // the entry telling the forward itself (`forwarded`) names nobody.
        const settled = answers.filter((a) => !a.forwarded);
        this.nameHeldHolder(settled.map((a) => String(a.question)), who, String(p.role));
        this.push({ kind: "info", text: heldAnsweredLine(who, settled.length, answers.length - settled.length) });
        break;
      }
      // Asked again after its runner was lost (AFK-7558): what its holder
      // had already settled came back from the call, routed nowhere.
      case "settled_answers_returned": {
        const n = Array.isArray(p.questions) ? p.questions.length : 0;
        this.push({ kind: "info", text: `${String(p.origin)} had already settled ${n === 1 ? "this question, so it was" : `these ${n} questions, so they were`} not asked again` });
        break;
      }
      // A person answered on the live card (AFK-1323): their words, as they
      // gave them, under the Questions row still waiting on them.
      case "question_answered":
        this.markQuestionsAnswered();
        this.push(answerItem(p, event.createdAt));
        break;
      // The user answered them there: a message nobody typed here.
      case "sitting_answered": {
        const n = Array.isArray(p.answers) ? p.answers.length : 0;
        // Each answer is its person's bubble (AFK-1323), with where it was
        // given beneath: the Inbox, a sitting, or nothing for the stored card
        // answered in this session itself.
        if (n > 0) {
          const where = !p.card ? "sitting" : p.here ? undefined : "inbox";
          for (const a of p.answers as Record<string, unknown>[]) this.push(answerItem(a, event.createdAt, where));
          const dropped = Array.isArray(p.dropped) ? (p.dropped as { question: string; header?: string; reason?: string }[]) : [];
          if (dropped.length > 0) {
            this.push({
              kind: "dropped_answers",
              dropped: dropped.map((d) => ({ title: d.header ?? d.question, reason: d.reason ?? null })),
            });
          }
          break;
        }
        // On its stored card rather than at the sitting (AFK-588).
        const where = p.card ? "you answered in the Inbox" : "the sitting answered";
        this.push({ kind: "info", text: `${where} ${n} of your questions` });
        break;
      }
      // The user answered the ops manager's amendment slides (AFK-526): sent
      // to it as a message nobody typed here, so a line of its own.
      case "amendments_answered": {
        const list = Array.isArray(p.amendments) ? (p.amendments as { trust: string; outcome: string }[]) : [];
        this.push({
          kind: "info",
          text: `the sitting answered ${list.map((a) => `${a.trust} ${a.outcome}`).join(", ") || "your amendments"}`,
        });
        break;
      }
      // The readiness check (AFK-527): the platform asked the ops manager to
      // check todos, or told an assembling product manager its checks
      // landed — each a message nobody typed here, so a line of its own.
      case "readiness_asked":
        this.push({
          kind: "info",
          text: `readiness check asked · ${Array.isArray(p.todos) ? p.todos.join(", ") : "todos"}`,
        });
        break;
      case "readiness_checked":
        this.push({
          kind: "info",
          text: `readiness checked · ${Array.isArray(p.todos) ? p.todos.join(", ") : "todos"}`,
        });
        break;
      // A sent invite to accept (AFK-608): the platform told a live ops
      // manager, a message nobody typed here.
      case "invite_to_accept":
        this.push({
          kind: "info",
          text: `invite to accept · ${Array.isArray(p.todos) ? p.todos.join(", ") : "asks"}`,
        });
        break;
      case "sitting_briefed":
        this.push({ kind: "info", text: "the deck's rules, sent ahead of your message" });
        break;
      // The user stepped into a demo's preparation (AFK-448): the platform's
      // line to them, never something the model was sent.
      case "demo_joined":
        this.push({
          kind: "info",
          text: "You've joined, so you go through the deck together. If it asks you something, nothing fails.",
        });
        break;
      // The deck settled as assembled, and the platform compacted the
      // product manager before it presents (AFK-478). The command itself
      // was a message nobody typed, so it is a line rather than a bubble.
      case "assembly_compacted":
        this.push({ kind: "info", text: "deck prepared · compacting before you start" });
        break;
      // A Do compacting before a long rest (AFK-5687): one row, drawn as the
      // platform sends the compaction and reworded as it ends, never a second.
      case "rest_compaction":
        this.push({ kind: "info", text: REST_COMPACTING });
        break;
      case "rest_compacted": {
        const row = restCompactedRow(p);
        const at = this.items.findLastIndex((i) => i.kind === "info" && i.text === REST_COMPACTING);
        if (at === -1) this.push(row);
        else this.patch(at, { text: row.text, by: row.by });
        break;
      }
      // A Do sounded finished with its todo still open, and the platform
      // asked instead of waiting for the user to (AFK-432). Sent as a
      // message nobody typed, so it is a line rather than a user bubble.
      case "close_nudged":
        this.push({ kind: "info", text: `${p.todo} still open · nudged to close it` });
        break;
      // A Do still asking, whose todo holds no wait or rest, was told
      // nothing would wake it before afk parked it (AFK-3840).
      case "no_wake_told":
        this.push({ kind: "info", text: `${p.todo} holds no wait or rest · told nothing will wake it` });
        break;
      // A Do had rested an hour on its own background task, and was told
      // so before afk parks it (AFK-13477).
      case "ceiling_told":
        this.push({ kind: "info", text: `${p.todo} waited an hour on a background task · told before afk parks it` });
        break;
      // A turn the user did not start read as asking them, and the platform
      // asked the session first whether it needs them (AFK-803).
      case "ask_nudged":
        this.push({ kind: "info", text: "read as asking you · nudged to ask properly or say it doesn't" });
        break;
      // Claude Code cancelled a call on its own and said the user declined
      // it, and the platform told the session nobody did (AFK-1497).
      case "phantom_cancel":
        this.push({ kind: "info", text: "call cancelled by Claude Code · told nobody declined it" });
        break;
      // The start before this one was lost when afk's server restarted
      // before it came up, and the ready sweep started it again (AFK-3841).
      case "start_lost":
        this.push({ kind: "info", text: "its first start was lost to a restart · afk started it again" });
        break;
      // A pressed Revive whose Do couldn't be resumed after all (AFK-11146): this Do started in its place.
      case "start_unresumed":
        this.push({ kind: "info", text: `The parked Do couldn't be resumed, so a new Do started on ${String(p.todo ?? "it")}` });
        break;
      // A person's conversation the restart took before its first turn
      // (AFK-5904): afk started it again with its first message, or could not
      // and offers the press, which a later start withdraws.
      case "first_start_lost":
        this.push({ kind: "start_again", why: String(p.why ?? "the platform restarted"), again: String(p.again ?? ""), offered: true });
        break;
      case "started_again": {
        for (let i = 0; i < this.items.length; i++) if (this.items[i].kind === "start_again") this.patch(i, { offered: false });
        this.push(
          isActor(p.by)
            ? { kind: "info", text: "started again from the first message by", by: { id: p.by.id, name: p.by.name } }
            : { kind: "info", text: "a restart took the first turn · afk started the session again from the first message" },
        );
        break;
      }
      case "error":
        this.push({ kind: "error", text: String(p.message) });
        break;
      // Claude Code no longer had the conversation a revive resumed
      // (AFK-2212): the platform stops waking it, and says so once.
      case "conversation_lost":
        this.push({ kind: "info", text: "Claude Code no longer has this conversation · afk won't wake it again" });
        break;
      // A revive that started afresh (AFK-11535): why, then what it was told.
      case STARTED_AFRESH_EVENT: {
        this.push({ kind: "info", text: startedAfreshLine(p as unknown as AfreshReason) });
        const text = promptWordsOf(p);
        if (text !== null) this.push({ kind: "prompt", text, words: true, ...(event.createdAt ? { at: event.createdAt } : {}) });
        break;
      }
      case "sdk":
        this.applySdk(p, event.createdAt);
        break;
      // A role's held words told to its live session (AFK-8486): the event
      // carries them whole as its `role-words` stamp, and they are afk's
      // prompt for the turn they start, as a wake's task is. Any other
      // platform message with no line of its own, a work review's among
      // them, keeps its words as `platformWords` (AFK-10919), drawn the same way.
      default: {
        const text = promptWordsOf(p);
        if (text === null) break;
        this.push({ kind: "prompt", text, words: true, ...(event.createdAt ? { at: event.createdAt } : {}) });
        break;
      }
    }
  }

  /** Whether the last row before the turn's `init` (`seq`) is a prompt a role's held words drew. */
  private headedByWords(seq: number): boolean {
    const after = this.items.findIndex((i) => parseInt(i.id ?? "", 10) >= seq);
    const before = this.items[(after === -1 ? this.items.length : after) - 1];
    return before?.kind === "prompt" && before.words === true;
  }

  private applySdk(m: Record<string, unknown>, at: string) {
    const type = m.type as string;
    if (type === "system" && m.subtype === "init") {
      // `user_input`'s twin for a turn the session started for itself: a
      // queued peer message, a wakeup, a background task landing.
      this.rest = null;
      if (typeof m.model === "string" && m.model) this.model = m.model;
      this.engine = m.afk_engine === "kiro" ? "kiro" : "claude";
      // The SDK can emit init more than once per session; only announce the first.
      if (!this.items.some((i) => i.kind === "info" && i.text.startsWith("session started"))) {
        this.push({ kind: "info", text: `session started · ${this.engine === "kiro" ? "Kiro · " : ""}${m.model ?? ""}` });
      }
      return;
    }
    if (type === "system" && m.subtype === "afk_context") {
      // A Kiro session's context (AFK-6741): Kiro reports a percentage of the
      // model's window, never tokens, so the pie and the Vitals meter read it
      // as that share of the window. It goes into no message's usage.
      const window = typeof m.context_window === "number" && m.context_window > 0 ? m.context_window : this.usage.contextWindow;
      if (typeof m.percent === "number" && window > 0) {
        this.usage.contextWindow = window;
        this.usage.totalTokens = Math.round((m.percent / 100) * window);
      }
      return;
    }
    if (type === "system" && m.subtype === "permission_denied") {
      // Auto mode refused a call without asking anyone (AFK-164). The SDK
      // sends this between the call and the refusal it hands the model, so
      // the row is normally there already; it is kept like a result in case
      // a fold cut between the two.
      const toolId = str(m.tool_use_id);
      if (!toolId) return;
      const denial: Denial = {
        reasonType: str(m.decision_reason_type) || undefined,
        reason: str(m.decision_reason) || undefined,
      };
      this.denials.set(toolId, denial);
      const at = this.toolIndex(toolId);
      if (at !== -1) this.patch(at, { denial });
      return;
    }
    if (type === "system" && m.subtype === "afk_memory_sync") {
      // The runner's memory exchanges failing, or working again (AFK-3937).
      const failures = typeof m.failures === "number" ? m.failures : 1;
      const since = typeof m.since === "string" ? m.since.slice(11, 16) : "";
      this.push(
        m.state === "recovered"
          ? { kind: "info", text: `memory reaches the store again · ${failures === 1 ? "an exchange" : `${failures} exchanges`} failed from ${since} UTC` }
          : { kind: "info", text: `memory isn't reaching the store · ${str(m.error)}` },
      );
      return;
    }
    if (type === "system" && m.subtype === TRANSCRIPT_KEPT_SUBTYPE) {
      // The hub kept a pod's transcript in part or not at all, for its size (AFK-8988).
      const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
      this.push({ kind: "info", text: transcriptKeptWords({ kept: m.kept === "since_compaction" ? "since_compaction" : "none", bytes: n(m.bytes), sent: n(m.sent), most: typeof m.most === "number" ? m.most : null }) });
      return;
    }
    if (type === "system" && m.subtype === "compact_boundary") {
      // The window was just emptied. Nothing says so but this: the next
      // assistant message reports the compacted total, and until it arrives
      // a stale count would show the pie at its most alarming exactly when
      // the problem has been solved.
      this.usage.totalTokens = 0;
      return;
    }
    if (type === "result") {
      // The turn is over; anything still marked streaming was cut off
      // (interrupt/abort) and must stop blinking.
      this.endStreams();
      // And the input any cut-off tool call was accumulating is nobody's now:
      // a stop only ever completes a placeholder that is still streaming.
      this.toolJsonBuffers.clear();
      // The only message that says how big this model's window is. Keyed by
      // the model `init` named — NOT by the one assistant messages carry,
      // which is the served id and drops the variant suffix: a session on
      // `claude-opus-5[1m]` reports `claude-opus-5` on every assistant
      // message and would miss this map entirely. Absent for a turn that
      // never reached the model (a startup error zeroes it), so each half
      // falls back to what we already knew rather than to zero.
      const perModel = (m.modelUsage as Record<string, ModelUsage> | undefined)?.[
        this.model ?? ""
      ];
      if (perModel) {
        this.usage.contextWindow = perModel.contextWindow ?? this.usage.contextWindow;
        this.usage.maxOutputTokens = perModel.maxOutputTokens ?? this.usage.maxOutputTokens;
      }
      return;
    }
    if (type === "stream_event") {
      this.applyStreamEvent(m.event as Record<string, unknown>, at);
      return;
    }
    if (type === "assistant") {
      const message = m.message as { content: ContentBlock[]; usage?: MessageUsage };
      // Everything the window is holding, as the extension counts it: the
      // cached reads are context too, however little they cost. Each message
      // carries the running total, so this is an assignment, not a sum.
      //
      // A subagent's messages arrive on the same stream carrying their own
      // (much smaller) usage, and they are not this conversation's context —
      // `parent_tool_use_id` is what tells them apart.
      if (message.usage && !m.parent_tool_use_id) {
        const u = message.usage;
        this.usage.totalTokens =
          (u.input_tokens ?? 0) +
          (u.cache_creation_input_tokens ?? 0) +
          (u.cache_read_input_tokens ?? 0) +
          (u.output_tokens ?? 0);
      }
      // Streaming placeholders for this message are replaced by the final blocks,
      // and the half-built tool inputs with them. Left behind, a buffer would
      // be completed by a later stop on the same index, onto whatever tool
      // placeholder is streaming then, and it is what made a fold with its
      // dead stream deltas pruned differ from one without (AFK-503).
      this.dropStreams();
      this.toolJsonBuffers.clear();
      // An afk-tool call is the harness call it stands for (AFK-7503): read
      // so here too, for an event stored before afk read it so on arrival.
      for (const block of (message.content ?? []).map(harnessBlock)) {
        if (block.type === "text" && block.text?.trim()) {
          this.push({ kind: "text", text: block.text });
        } else if (block.type === "thinking" && block.thinking?.trim()) {
          this.push({ kind: "thinking", text: block.thinking });
        } else if (block.type === "tool_use" && block.id) {
          const known = this.toolResults.get(block.id);
          const name = block.name ?? "tool";
          const row: ItemBody = {
            kind: "tool",
            toolId: block.id,
            name,
            input: block.input,
            result: known?.text,
            isError: known && foldedError(name, known),
            denial: this.denials.get(block.id),
            at,
            ...(block.shell ? { shell: block.shell } : {}),
          };
          if (block.shell) this.pushInShell(block.shell, row);
          else this.push(row);
        }
      }
      return;
    }
    if (type === "user") {
      const message = m.message as { content: unknown };
      const content = message?.content;
      if (typeof content === "string") {
        if (INTERRUPT_LABELS[content]) {
          this.push({ kind: "interrupt", text: INTERRUPT_LABELS[content] });
        }
        return;
      }
      if (!Array.isArray(content)) return;
      for (const block of content as ContentBlock[]) {
        if (block.type === "text" && block.text && INTERRUPT_LABELS[block.text]) {
          this.push({ kind: "interrupt", text: INTERRUPT_LABELS[block.text] });
          continue;
        }
        if (block.type !== "tool_result" || !block.tool_use_id) continue;
        const text = resultText(block.content);
        const isError = Boolean(block.is_error);
        this.toolResults.set(block.tool_use_id, { text, isError });
        const at = this.toolIndex(block.tool_use_id);
        if (at !== -1) this.patch(at, { result: text, isError: foldedError((this.items[at] as { name: string }).name, { text, isError }) });
      }
    }
  }

  private applyStreamEvent(e: Record<string, unknown>, at: string) {
    const type = e.type as string;
    if (type === "content_block_start") {
      const block = e.content_block as ContentBlock;
      const index = e.index as number;
      if (block.type === "text") {
        this.push({ kind: "text", text: "", streaming: true });
      } else if (block.type === "thinking") {
        this.push({ kind: "thinking", text: "", streaming: true });
      } else if (block.type === "tool_use" && block.id) {
        this.toolJsonBuffers.set(index, "");
        this.push({
          kind: "tool",
          toolId: block.id,
          name: block.name ?? "tool",
          input: undefined,
          streaming: true,
          at,
        });
      }
    } else if (type === "content_block_delta") {
      const delta = e.delta as Record<string, unknown>;
      if (delta.type === "text_delta" || delta.type === "thinking_delta") {
        const text = delta.type === "text_delta" ? delta.text : delta.thinking;
        const at = this.lastStreaming(delta.type === "text_delta" ? "text" : "thinking");
        if (at !== -1) {
          const item = this.items[at] as Extract<Item, { kind: "text" | "thinking" }>;
          this.patch(at, { text: item.text + String(text) });
        }
      } else if (delta.type === "input_json_delta") {
        const index = e.index as number;
        this.toolJsonBuffers.set(
          index,
          (this.toolJsonBuffers.get(index) ?? "") + String(delta.partial_json),
        );
      }
    } else if (type === "content_block_stop") {
      const index = e.index as number;
      const json = this.toolJsonBuffers.get(index);
      if (json !== undefined) {
        this.toolJsonBuffers.delete(index);
        for (let i = this.items.length - 1; i >= this.streamFloor(); i--) {
          const item = this.items[i];
          if (item.kind === "tool" && item.streaming && item.input === undefined) {
            let input: unknown;
            try {
              input = json ? JSON.parse(json) : {};
            } catch {
              input = json;
            }
            const harness = item.name === "Bash" ? harnessCallOf(asRecord(input).command) : null;
            this.patch(i, harness ?? { input });
            break;
          }
        }
      }
    }
  }

  /**
   * The whole of this transcript, as JSON — what the server folds once and
   * the browser resumes from (AFK-139).
   *
   * Everything the class holds, the private maps included. Sending `items`
   * alone was the tempting shortcut and the wrong one: a fold that cuts
   * mid-turn on a live session leaves a tool result whose `tool_use` block
   * has not arrived, and a half-accumulated input JSON buffer, and the very
   * next event off the stream needs both to land where it would have.
   *
   * Only the *orphans* of `toolResults`, though. The map keeps every result
   * it has ever seen, and all but a few of those have long since been copied
   * onto the tool item they belong to — sending them all again put 40% on
   * the wire for text already in `items`. An entry whose item exists can
   * never be read again: it is consulted once, when the `tool_use` block
   * arrives, and that block has arrived.
   */
  snapshot(): TranscriptSnapshot {
    // One pass over the rows, not one per result: a long fold has thousands
    // of each (AFK-730).
    const placed = new Set<string>();
    for (const i of this.items) if (i.kind === "tool") placed.add(i.toolId);
    return {
      items: this.items,
      model: this.model,
      engine: this.engine,
      effort: this.effort,
      effortReported: this.effortReported,
      grill: this.grill,
      rest: this.rest,
      compactQueued: this.compactQueued,
      usage: this.usage,
      toolResults: [...this.toolResults].filter(([id]) => !placed.has(id)),
      denials: [...this.denials].filter(([id]) => !placed.has(id)),
      toolJsonBuffers: [...this.toolJsonBuffers],
      redactions: this.redactions,
      ...(this.openForward ? { openForward: this.openForward } : {}),
      ...(this.heldForwards.length > 0 ? { heldForwards: this.heldForwards } : {}),
    };
  }

  /** A transcript that goes on exactly where the snapshotted one left off. */
  static from(snap: TranscriptSnapshot): Transcript {
    const t = new Transcript();
    t.items = snap.items;
    t.streamsFrom = 0;
    t.model = snap.model;
    t.engine = snap.engine ?? null;
    t.effort = snap.effort;
    t.effortReported = snap.effortReported;
    t.grill = snap.grill;
    t.rest = snap.rest ?? null;
    t.compactQueued = snap.compactQueued ?? false;
    t.usage = snap.usage;
    t.toolResults = new Map(snap.toolResults);
    t.denials = new Map(snap.denials);
    t.toolJsonBuffers = new Map(snap.toolJsonBuffers);
    t.redactions = snap.redactions ?? 0;
    t.openForward = snap.openForward ?? null;
    t.heldForwards = snap.heldForwards ?? [];
    return t;
  }
}

/**
 * A `Transcript`'s state on the wire. Maps travel as entry arrays because
 * JSON has no Map; nothing else here needs translating.
 */
export interface TranscriptSnapshot {
  items: Item[];
  model: string | null;
  /** Absent from a fold made before AFK-6741, which reads as unknown. */
  engine?: "claude" | "kiro" | null;
  effort: EffortLevel | null;
  effortReported: boolean;
  grill: GrillView | null;
  rest: RestVerdict | null;
  compactQueued?: boolean;
  usage: { totalTokens: number; contextWindow: number; maxOutputTokens: number };
  toolResults: [string, { text: string; isError: boolean }][];
  denials: [string, Denial][];
  toolJsonBuffers: [number, string][];
  /** Secrets its history gave up (AFK-994); absent from a fold made before. */
  redactions?: number;
  /** A forward whose holder is not read yet (AFK-10926); absent where none is. */
  openForward?: OpenForward;
  /** Held forwards whose questions' holder is not read yet (AFK-11193); absent where none is. */
  heldForwards?: OpenForward[];
}

/** A forward's row, by id, and its event's payload. */
export interface OpenForward {
  row: string;
  p: Record<string, unknown>;
}

/**
 * The stream's first frame: the conversation as it stands at the seq the
 * viewer asked from (AFK-139). The events it has not seen when there are few
 * of them, or the fold of the whole conversation when there are many. Both
 * carry the seq they leave the viewer on, which is where the live relay
 * behind them picks up.
 *
 * Only the fold carries `status` — see `catchUp` in the stream route for why
 * a delta must not.
 */
export type SessionState =
  | { kind: "delta"; seq: number; events: SessionEvent[] }
  | { kind: "snapshot"; seq: number; status: SessionStatus; snapshot: TranscriptSnapshot };

/**
 * The stream's `tail` frame (AFK-15279): a long session's newest rows, sent
 * ahead of its snapshot while the server is still folding the log, for a
 * page with nothing on screen to draw meanwhile. The snapshot replaces them.
 * It carries no seq, so a reconnect after it starts from the top as before.
 */
export interface SessionTail {
  items: readonly Item[];
}

/* ---------- rendering helpers ---------- */

export function asRecord(input: unknown): Record<string, unknown> {
  return input && typeof input === "object" ? (input as Record<string, unknown>) : {};
}

export function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

export function basename(p: string): string {
  return p.split("/").filter(Boolean).pop() ?? p;
}

/** `mcp__harness__add_todo` → `harness [add_todo]`, like the extension. */
export function toolDisplayName(name: string): string {
  const m = name.match(/^mcp__(.+?)__(.+)$/);
  return m ? `${m[1]} [${m[2]}]` : name;
}

export function toolSummary(name: string, input: unknown): string {
  const i = asRecord(input);
  // `activity` stays for the `set_activity` calls stored transcripts still
  // carry; the tool itself went with AFK-188.
  const candidate =
    i.command ?? i.file_path ?? i.pattern ?? i.path ?? i.url ?? i.query ?? i.description ?? i.activity ?? i.stage ?? i.subStatus;
  if (typeof candidate === "string") return candidate;
  if (Object.keys(i).length === 0) return "";
  const json = JSON.stringify(i);
  return json.length > 80 ? json.slice(0, 77) + "…" : json;
}

/**
 * The page an Artifact call is about: the `url` it was handed, or the one its
 * publish came back with on the result's first line ("Published … at <url>").
 * Only ever `https:` — it becomes an href.
 */
function artifactUrl(input: unknown, result: string | undefined): string | undefined {
  const found =
    str(asRecord(input).url) || result?.split("\n", 1)[0].match(/https:\/\/[^\s"'<>()]+/)?.[0] || "";
  const url = found.replace(/[.,;:]+$/, "");
  return url.startsWith("https://") ? url : undefined;
}

/** A design a `publish_design` call put in afk (AFK-846), read off its result. */
export interface PublishedDesign {
  id: string;
  version: number;
  title: string;
  /** Its page on the board, at the version published. */
  href: string;
  /** The first board's still, where one was rendered. */
  still: string | null;
}

/** Whether a tool is afk's `publish_design`, whichever server carried it. */
export function isPublishDesign(name: string): boolean {
  return /^mcp__(harness|docs)__publish_design$/.test(name);
}

/**
 * What a `publish_design` call published, or null for any other call, a
 * failed one, or one still waiting on its result. The result is the tool's
 * JSON; a still's URL is kept to the board's own path, so the row works on
 * whichever host the transcript is read from.
 */
export function publishedDesign(name: string, result: string | undefined): PublishedDesign | null {
  if (!isPublishDesign(name) || !result) return null;
  let r: Record<string, unknown>;
  try {
    r = asRecord(JSON.parse(result));
  } catch {
    return null;
  }
  const id = str(r.design);
  const version = typeof r.version === "number" ? r.version : 0;
  if (!/^[0-9a-f-]{36}$/i.test(id) || version < 1) return null;
  const first = Array.isArray(r.stills) ? str(r.stills[0]) : "";
  const path = first.match(/\/api\/designs\/[^\s"'<>]+$/)?.[0] ?? null;
  return {
    id,
    version,
    title: str(r.title) || "Design",
    href: `/designs/${encodeURIComponent(id)}?v=${version}`,
    still: path,
  };
}

/**
 * Bold-name + monospace-secondary header, per the extension's per-tool rules.
 * `href` makes the secondary a link; only a tool whose result names a page
 * the human should open carries one.
 */
export function toolHeaderParts(
  name: string,
  input: unknown,
  result?: string,
): { title: string; secondary: string; mono: boolean; href?: string; internal?: boolean } {
  const i = asRecord(input);
  const design = publishedDesign(name, result);
  if (design) {
    // The design itself, linked, in place of the folder it was read from.
    return { title: "Design", secondary: `${design.title} · version ${design.version}`, mono: false, href: design.href, internal: true };
  }
  if (RESEARCH_TOOLS.has(name)) return { title: "Research", secondary: str(i.question).slice(0, 200), mono: false };
  // A client's wiki, read for its sessions (AFK-9816): the query, or the page's title.
  if (WIKI_SEARCH_TOOLS.has(name)) return { title: "Wiki search", secondary: wikiSearchWords(i, result), mono: false };
  if (WIKI_PAGE_TOOLS.has(name)) {
    const page = wikiView(name, result);
    if (page?.page?.title) return { title: "Wiki page", secondary: page.page.title.slice(0, 200), mono: false };
    // A page named by url shows its path, as WebFetch's URL is drawn, until a title comes back (AFK-10334).
    if (str(i.url)) return { title: "Wiki page", secondary: wikiAddressPath(str(i.url)).slice(0, 200), mono: true };
    return { title: "Wiki page", secondary: (str(i.title) || str(i.id)).slice(0, 200), mono: false };
  }
  // A file attached to a page (AFK-10338): its name, or the id the call named until a name comes back.
  if (WIKI_ATTACHMENT_TOOLS.has(name)) {
    const file = wikiView(name, result);
    return { title: "Wiki attachment", secondary: (file?.attachment?.name ?? (str(i.name) || str(i.id))).slice(0, 200), mono: false };
  }
  switch (name) {
    case "Artifact": {
      // A session that publishes a canvas asks about "the link above" as if
      // the publish had shown it, and in a Claude Code host it would have. Here
      // the URL sat in the collapsed OUT body as dead text, so the row carries
      // it instead (AFK-165).
      const href = artifactUrl(input, result);
      return { title: "Artifact", secondary: href ?? (basename(str(i.file_path)) || str(i.action)), mono: true, href };
    }
    case "Read": {
      const file = basename(str(i.file_path));
      let range = "";
      if (typeof i.offset === "number") {
        range = typeof i.limit === "number" ? ` (lines ${i.offset}-${i.offset + i.limit})` : ` (from line ${i.offset})`;
      }
      return { title: "Read", secondary: file + range, mono: true };
    }
    case "Bash":
      // The extension shows the description, not the command; command is the IN row.
      return { title: "Bash", secondary: str(i.description) || str(i.command), mono: !i.description };
    case "Edit":
    case "Write":
    case "NotebookEdit":
      return { title: name, secondary: basename(str(i.file_path) || str(i.notebook_path)), mono: true };
    case "Glob":
    case "Grep":
      return { title: name, secondary: str(i.pattern) + (str(i.path) ? ` in ${str(i.path)}` : ""), mono: true };
    case "WebFetch":
      return { title: "WebFetch", secondary: str(i.url), mono: true };
    case "WebSearch":
      return { title: "WebSearch", secondary: str(i.query), mono: true };
    case "Task":
    case "Agent":
      return { title: "Agent", secondary: str(i.description) || str(i.prompt).slice(0, 80), mono: false };
    case "TodoWrite":
      return { title: "Update Todos", secondary: "", mono: false };
    case AGENDA_TOOL: {
      // The strip above the composer is already showing this list in full;
      // the row only has to say that it moved.
      const decisions = decisionsIn(input);
      const settled = decisions?.filter((d) => d.answer).length ?? 0;
      return {
        title: "Decisions",
        secondary: decisions ? `${settled} of ~${decisions.length}` : "",
        mono: false,
      };
    }
    case COMMAND_TOOL:
      // The command itself, not the title: the row is what you scan a
      // transcript for later, and "did I run that `az keyvault` line?" is the
      // question you are scanning with.
      return { title: "Run yourself", secondary: str(i.command), mono: true };
    case QUESTIONS_TOOL: {
      // The card asked these and the strip records the answers; the row only
      // has to say which ground the batch covered.
      // A call that proposes teams (AFK-14771) names them, as a batch names its headers.
      const teams = asRecord(input).teams;
      if (Array.isArray(teams)) return { title: "New teams", secondary: teams.map((t) => str(asRecord(t).name)).filter(Boolean).join(" · "), mono: false };
      const qs = asRecord(input).questions;
      const headers = Array.isArray(qs)
        ? qs.map((q) => str(asRecord(q).header) || str(asRecord(q).question)).filter(Boolean)
        : [];
      return { title: "Questions", secondary: headers.join(" · "), mono: false };
    }
    case FILE_ASK_TOOL:
      // The ops manager's ask (AFK-10867): its title, then each step's fields by name and kind, which the JSON cut at 80 hid.
      return { title: toolDisplayName(name), secondary: [str(i.title), ...askFieldsWords(i.steps)].filter(Boolean).join(" · "), mono: false };
    default:
      return { title: toolDisplayName(name), secondary: toolSummary(name, input), mono: true };
  }
}

/** The ops manager's `file_ask`, whose row lists each step's fields (AFK-10867). */
export const FILE_ASK_TOOL = "mcp__harness__file_ask";

/** Each step's fields as `file_ask` was handed them, "step 3: VERSION_SHOWN (text)", in step order; nothing for a step with none. */
export function askFieldsWords(steps: unknown): string[] {
  if (!Array.isArray(steps)) return [];
  return steps.flatMap((step, i) => {
    const fields = asRecord(step).fields;
    if (!Array.isArray(fields) || fields.length === 0) return [];
    const named = fields.map((f) => `${str(asRecord(f).name) || "?"} (${str(asRecord(f).kind) || "?"})`);
    return [`step ${i + 1}: ${named.join(", ")}`];
  });
}

/** What goes in the IN row (null = nothing worth showing). */
export function toolInContent(name: string, input: unknown): string | null {
  if (input === undefined) return null;
  const i = asRecord(input);
  // A research request is its question, as it was sent (AFK-1007).
  if (RESEARCH_TOOLS.has(name)) return str(i.question) || null;
  switch (name) {
    case "Bash":
      return str(i.command) || null;
    case "Write":
      return str(i.content) || null;
    case "Read":
    case "TodoWrite":
    case AGENDA_TOOL:
    case QUESTIONS_TOOL:
    case COMMAND_TOOL:
      return null;
    default: {
      const json = JSON.stringify(input, null, 2);
      return json === "{}" ? null : json;
    }
  }
}

/* ---------- designs (AFK-232) ---------- */

/** The tool a session publishes a page or a canvas to claude.ai with. */
export const ARTIFACT_TOOL = "Artifact";

/** The file a canvas is published as — a Design Artifact type's `canvas.json`. */
const CANVAS_FILE = "canvas.json";

/** One page a session published, however many times. */
export interface Design {
  url: string;
  title: string;
  /** "canvas" when it was made from an Artifact type or published as one. */
  kind: "canvas" | "page";
  publishes: number;
  /** The last publish's time, where the transcript carries one. */
  lastPublishedAt?: string;
}

/**
 * Whether an Artifact call publishes a page: `action` absent or `publish`,
 * and not an upload to the page's asset store. Reads, lists, quickstarts,
 * comments and the rest change nothing anyone would open.
 */
function isPublish(input: unknown): boolean {
  const i = asRecord(input);
  return (i.action === undefined || i.action === "publish") && i.asset !== true;
}

/**
 * The pages a session published, newest publish first — the details pane's
 * Designs section. The call *is* the record, as with the agenda: grouped by
 * the page `artifactUrl()` recovers, so a create (whose URL is only on its
 * result) and every later publish to that URL are one row. A failed call is
 * not a publish, and a create still waiting on its result has no page yet.
 *
 * Named by a create's `title`, else by the file it published, else by the
 * page's id: only a create from a type carries a title, and a page updated
 * here but made in another conversation has nothing else.
 */
export function designsFrom(items: Item[]): Design[] {
  // Re-inserted on every publish, so the map's order is oldest publish first.
  const byUrl = new Map<string, Design>();
  const titled = new Set<string>();
  for (const item of items) {
    if (item.kind !== "tool" || item.name !== ARTIFACT_TOOL || item.isError) continue;
    if (!isPublish(item.input)) continue;
    const url = artifactUrl(item.input, item.result);
    if (!url) continue;
    const i = asRecord(item.input);
    const file = basename(str(i.file_path));
    const design: Design = byUrl.get(url) ?? {
      url,
      title: url.split("/").filter(Boolean).pop() ?? url,
      kind: "page",
      publishes: 0,
    };
    design.publishes += 1;
    if (item.at) design.lastPublishedAt = item.at;
    if (str(i.type_url) || file === CANVAS_FILE) design.kind = "canvas";
    if (str(i.title)) {
      design.title = str(i.title);
      titled.add(url);
    } else if (!titled.has(url) && file && file !== CANVAS_FILE) {
      design.title = file.replace(/\.[^.]+$/, "") || file;
    }
    byUrl.delete(url);
    byUrl.set(url, design);
  }
  return [...byUrl.values()].reverse();
}

/* ---------- the decision inventory (AFK-65) ---------- */

/**
 * The tool a session declares its decisions with. The call *is* the record —
 * nothing on the server holds an agenda — so the transcript is where the
 * strip reads it from, which is what makes it survive a replay, a revive and
 * a reconnect without any state to rebuild.
 */
export const AGENDA_TOOL = "mcp__harness__set_agenda";

/**
 * The pipelined question channel (AFK-102): the session sends the question it
 * is asking plus speculative successors, serves them from its own queue with
 * no wait, and takes the answers back per-question. `tools/questions.ts` owns
 * the shapes, `grill.ts` owns the queue, and the call parks on the permission
 * slot while it waits.
 */
export const QUESTIONS_TOOL = "mcp__harness__ask_questions";

/**
 * `request_command` (AFK-276): the session hands over a command only the human
 * can run, and the card places it at a prompt in the terminal without running
 * it. `tools/command.ts` holds the tool, its schema and caps, `command-card.ts`
 * the card's refusal, routed question and stored note, `CommandCard.tsx`
 * draws it, and the call parks on the permission slot like `ask_questions`.
 */
export const COMMAND_TOOL = "mcp__harness__request_command";

/** What a settled `request_command` says, read back off its result. */
export interface CommandRecord {
  ran: boolean;
  /** The human's own words, where they typed any. */
  said?: string;
  /**
   * Where the ops manager took it (AFK-7220): still with it, placed in the
   * user's Inbox, answered by one of its moves, or refused for missing
   * `why_yours` or `tried`. Absent on a command the user answered.
   */
  route?: "with_ops" | "placed" | "answered" | "sourced" | "own" | "refused";
  /** The ops manager's own words, with an answer. */
  answer?: string;
}

const COMMAND_ROUTES = new Set(["with_ops", "placed", "answered", "sourced", "own"]);

/**
 * The outcome of a settled command card, for the line under its row.
 *
 * Read off the result rather than held anywhere, the way the agenda and the
 * designs are: the call *is* the record, so this survives a replay, a revive
 * and a reconnect with nothing to rebuild. A call still in flight, one that
 * errored, and one whose result is not this tool's shape all come back null,
 * and the row draws as any other tool's.
 */
export function commandOutcome(result: string | undefined, isError = false): CommandRecord | null {
  if (!result) return null;
  // Refused for a missing why_yours or tried (AFK-7220): an error naming them.
  if (isError) return result.includes(COMMAND_FIELDS_REFUSED) ? { ran: false, route: "refused" } : null;
  try {
    const parsed = asRecord(JSON.parse(result));
    const route = COMMAND_ROUTES.has(str(parsed.route)) ? (str(parsed.route) as CommandRecord["route"]) : undefined;
    if (typeof parsed.ran !== "boolean" && !route) return null;
    return {
      ran: parsed.ran === true,
      ...(str(parsed.said) ? { said: str(parsed.said) } : {}),
      ...(route ? { route } : {}),
      ...(str(parsed.answer) ? { answer: str(parsed.answer) } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * A research request (AFK-1007) on each server that serves it: `harness` for
 * a session on a product, `docs` for a client's. Its row reads "Research",
 * with the question; opened, it shows what came back as research output,
 * never as the session's own words: the answer, its sources, and each fetch
 * the research session made.
 */
export const RESEARCH_TOOLS = new Set(["mcp__harness__research", "mcp__docs__research"]);

export interface ResearchView {
  status: "answered" | "refused" | "failed";
  answer: string | null;
  sources: { url: string; title?: string }[];
  fetches: { kind: string; target: string; ok: boolean | null }[];
  reason: string | null;
}

/** A research call's result, read for its row; null where it isn't one. */
export function researchView(name: string, result: string | undefined): ResearchView | null {
  if (!RESEARCH_TOOLS.has(name) || !result) return null;
  try {
    const r = asRecord(JSON.parse(result));
    if (r.research_output !== true) return null;
    const status = r.status === "answered" || r.status === "refused" || r.status === "failed" ? r.status : null;
    if (!status) return null;
    const list = (v: unknown) => (Array.isArray(v) ? v.map(asRecord) : []);
    return {
      status,
      answer: str(r.answer) || null,
      sources: list(r.sources)
        .filter((x) => /^https?:\/\//i.test(str(x.url)))
        .map((x) => ({ url: str(x.url), ...(str(x.title) ? { title: str(x.title) } : {}) })),
      fetches: list(r.fetches)
        .filter((x) => str(x.target))
        .map((x) => ({ kind: str(x.kind) || "fetch", target: str(x.target), ok: x.ok === null ? null : x.ok !== false })),
      reason: str(r.reason) || null,
    };
  } catch {
    return null;
  }
}

/**
 * The wiki tools (AFK-9816) on each server that serves them: `harness`, and
 * `docs` for a client's session spawned before AFK-8603. A search's row
 * reads "Wiki search" with its query, a page's "Wiki page" with its title,
 * an attachment's "Wiki attachment" with its name (AFK-10338);
 * opened, each shows what came back as wiki text, from outside and
 * untrusted, never as the session's own words.
 */
export const WIKI_SEARCH_TOOLS = new Set(["mcp__harness__search_wiki", "mcp__docs__search_wiki"]);
export const WIKI_PAGE_TOOLS = new Set(["mcp__harness__read_wiki_page", "mcp__docs__read_wiki_page"]);
/** `read_wiki_attachment` (AFK-10338), served only where the harness serves the wiki tools. */
export const WIKI_ATTACHMENT_TOOLS = new Set(["mcp__harness__read_wiki_attachment"]);

/**
 * Whether a tool's rows read its result as JSON (AFK-11515): the cards, a
 * command's outcome, a design, research and the wiki tools. A long
 * session's fold holds every other result cut (`fold-cache.ts`), and these
 * whole, since a cut one would no longer parse.
 */
export function readsWholeResult(name: string): boolean {
  return (
    name === QUESTIONS_TOOL ||
    name === COMMAND_TOOL ||
    isPublishDesign(name) ||
    RESEARCH_TOOLS.has(name) ||
    WIKI_SEARCH_TOOLS.has(name) ||
    WIKI_PAGE_TOOLS.has(name) ||
    WIKI_ATTACHMENT_TOOLS.has(name)
  );
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * A wiki search's row (AFK-10336): the query, cut at 200, then each filter
 * the call gave, in a fixed order, or the filters alone with no query.
 * `since` is worded from the call's own `YYYY-MM-DD` parts, never through a
 * Date, so it reads as the day the call named in every time zone; `under`
 * names the page's title once the result brings one back.
 */
export function wikiSearchWords(input: Record<string, unknown>, result?: string): string {
  const list = (v: unknown) => (Array.isArray(v) ? v.map(str) : [str(v)]).filter(Boolean);
  const parts = [str(input.query).slice(0, 200)];
  const spaces = list(input.space);
  if (spaces.length) parts.push(`in ${spaces.join(", ")}`);
  const labels = list(input.label);
  if (labels.length) parts.push(`label ${labels.join(", ")}`);
  if (str(input.title)) parts.push(`titled "${str(input.title)}"`);
  const since = str(input.since);
  if (since) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(since);
    const month = m ? MONTHS[Number(m[2]) - 1] : undefined;
    parts.push(`since ${m && month ? `${Number(m[3])} ${month} ${m[1]}` : since}`);
  }
  const under = str(input.under);
  if (under) {
    let title = "";
    try {
      title = str(asRecord(asRecord(JSON.parse(result ?? "")).under).title);
    } catch {}
    parts.push(`under ${title || `page ${under}`}`);
  }
  if (input.blog_posts === true) parts.push("blog posts too");
  if (input.newest_first === true) parts.push("newest first");
  return parts.filter(Boolean).join(" · ");
}

export interface WikiView {
  /** "Wiki text · from Acme's Confluence, untrusted", as the tool said it. */
  head: string;
  /**
   * A search's pages, each with when it last changed (AFK-10335), an ISO
   * time worded in the browser; empty on a row stored before.
   */
  results?: { title: string; space: string; excerpt: string; url: string; changedAt: string }[];
  /** A page read whole, with its version and when that was made: null and empty on a row stored before AFK-10335. */
  page?: { title: string; space: string; text: string; url: string; children: string[]; version: number | null; changedAt: string };
  /** A file attached to a page, read as text: `cutAt` where the text was cut, the `from` to read on with. */
  attachment?: { name: string; page: string; space: string; text: string; cutAt: number | null };
}

/** A wiki call's result, read for its row; null where it isn't one, or it failed. */
export function wikiView(name: string, result: string | undefined): WikiView | null {
  if ((!WIKI_SEARCH_TOOLS.has(name) && !WIKI_PAGE_TOOLS.has(name) && !WIKI_ATTACHMENT_TOOLS.has(name)) || !result) return null;
  try {
    const r = asRecord(JSON.parse(result));
    const head = str(r.wiki_text);
    if (!head) return null;
    const link = (u: unknown) => (/^https?:\/\//i.test(str(u)) ? str(u) : "");
    const when = (t: unknown) => (str(t) && !Number.isNaN(new Date(str(t)).getTime()) ? str(t) : "");
    if (WIKI_SEARCH_TOOLS.has(name)) {
      const results = (Array.isArray(r.results) ? r.results.map(asRecord) : []).map((x) => ({ title: str(x.title), space: str(x.space), excerpt: str(x.excerpt), url: link(x.url), changedAt: when(x.changedAt) }));
      return { head, results };
    }
    if (WIKI_ATTACHMENT_TOOLS.has(name)) {
      const cut = typeof r.nextFrom === "number" && r.nextFrom > 0 ? r.nextFrom : null;
      return { head, attachment: { name: str(r.name), page: str(asRecord(r.page).title), space: str(r.space), text: str(r.text), cutAt: cut } };
    }
    const children = Array.isArray(r.children) ? r.children.map((c) => str(asRecord(c).title)).filter(Boolean) : [];
    const version = typeof r.version === "number" && Number.isInteger(r.version) && r.version > 0 ? r.version : null;
    return { head, page: { title: str(r.title), space: str(r.space), text: str(r.text), url: link(r.url), children, version, changedAt: when(r.changedAt) } };
  } catch {
    return null;
  }
}

/**
 * The card a write to the ops manager's Ops policy parks on (AFK-437,
 * adr/0046). Not a tool the CLI calls — the doc tool that was called is the
 * transcript's row — but the name the permission slot holds while the user
 * decides, so the card can draw the policy change word for word rather than
 * the doc tool's input. Named under the harness prefix so nothing reads it as
 * a tool of the CLI's own.
 */
export const OPS_POLICY_TOOL = "mcp__harness__ops_policy";

/**
 * The card a declared tool's declaration, change or removal parks on, and a
 * call using one of its "ask" arguments (AFK-991): `set_tool`, `remove_tool`
 * or `call_tool` was the call, and this is the name the permission slot holds
 * while the user decides, so the card can draw the tool or the call word for
 * word. Named like `OPS_POLICY_TOOL`, for its reason. It replaced the
 * production action's card, `mcp__harness__production_action`, when
 * production actions became declared tools.
 */
export const DECLARED_TOOL_CARD = "mcp__harness__declared_tool";

/**
 * The card a delivery target's declaration, change or removal parks on, and
 * a delivery whose target the Ops policy reserves to the user (AFK-636,
 * ADR 0064): `set_target`, `remove_target` or `deliver` was the call, and
 * this is the name the slot holds so the card can draw the target or the
 * change set word for word.
 */
export const DELIVERY_TOOL = "mcp__harness__delivery";

/**
 * The card a repo's loosened guards wait on (AFK-2003): `update_repo`
 * switching `public`, `dco` or `lander` off, `auto_push` on, or moving
 * `toolchain`. A slot of its own rather than `DELIVERY_TOOL`'s, so a page from
 * a release before draws it as a card it doesn't know, with its JSON, never
 * as a delivery target; and so it waits on Guardrail approvers.
 */
export const REPO_GUARDS_CARD = "mcp__harness__repo_guards";

/**
 * The card a drafted loose end waits on (AFK-1162): a Do that found work
 * which only asked whether to file it drafts the todo on its `ask_questions`
 * card and closes, and this is the stored card whose Accept files the draft
 * as written, with no session revived. Named like `OPS_POLICY_TOOL`, for its
 * reason: no call is behind it, and nothing spends it but the platform.
 */
export const DRAFTED_TODO_CARD = "mcp__harness__drafted_todo";

/**
 * The card an issue afk would file in a public tracker waits on (AFK-2655):
 * `add_todo` naming an unmanaged product whose tracker the connection reads
 * as public, once its filing has passed the reach gate, the terms and the
 * judge. Named like `OPS_POLICY_TOOL`, for its reason. Its Accept lets the
 * identical `add_todo` through to the tracker, once. It goes where the
 * filing session's own cards go, so whoever steers that session's work
 * answers it, never an approver group.
 */
export const UPSTREAM_ISSUE_CARD = "mcp__harness__upstream_issue";

/** One decision, as `set_agenda` carries it: an answer is what settles it. */
export interface Decision {
  decision: string;
  answer?: string;
}

export interface Agenda {
  decisions: Decision[];
  /** How many carry an answer. */
  settled: number;
  /** Index of the one being asked now — `decisions.length` once none is left. */
  current: number;
  /**
   * Decisions the latest call has that the one before it did not. It stays
   * on screen until the next call, which is exactly one question's worth —
   * long enough to say "your last answer opened this", not long enough to
   * become furniture.
   */
  added: string[];
  /**
   * Whether the human has spoken since the list was declared — the answer to
   * the question the call was asking. Only `user_input` counts, and nothing
   * else in the platform emits one: the outage retry pushes its "Please
   * continue" straight onto the input queue precisely so that it cannot be
   * mistaken for the human speaking (AFK-96).
   */
  spokenSince: boolean;
}

function decisionsIn(input: unknown): Decision[] | null {
  const raw = asRecord(input).decisions;
  if (!Array.isArray(raw)) return null;
  const out: Decision[] = [];
  for (const d of raw) {
    const decision = str(asRecord(d).decision);
    if (!decision) return null;
    const answer = str(asRecord(d).answer);
    out.push(answer ? { decision, answer } : { decision });
  }
  return out.length > 0 ? out : null;
}

/**
 * The agenda as it stands, from the last `set_agenda` call in the transcript,
 * or null where the session has never declared one. A call that failed is
 * skipped — a rejected list never became the agenda — while one still
 * awaiting its result counts, so the strip moves the moment the call is made.
 */
export function agendaFrom(items: Item[]): Agenda | null {
  const calls: Decision[][] = [];
  let declaredAt = -1;
  for (let i = items.length - 1; i >= 0 && calls.length < 2; i--) {
    const item = items[i];
    if (item.kind !== "tool" || item.name !== AGENDA_TOOL || item.isError) continue;
    const decisions = decisionsIn(item.input);
    if (!decisions) continue;
    if (calls.length === 0) declaredAt = i;
    calls.push(decisions);
  }
  const [decisions, previous] = calls;
  if (!decisions) return null;
  const before = new Set((previous ?? []).map((d) => d.decision));
  const asking = decisions.findIndex((d) => !d.answer);
  return {
    decisions,
    settled: decisions.filter((d) => d.answer).length,
    current: asking === -1 ? decisions.length : asking,
    added: previous ? decisions.filter((d) => !before.has(d.decision)).map((d) => d.decision) : [],
    spokenSince: items.slice(declaredAt + 1).some((it) => it.kind === "user"),
  };
}

/**
 * Whether the strip should still be on screen (AFK-97).
 *
 * The list itself cannot say when the questioning ended: a grill finishes on
 * the human's answer, so the closing call that would mark every decision
 * settled is one no session ever makes — which is why the strip used to sit
 * at "7 of ~8" through three hours of building. It is derived here instead,
 * from structure alone, so it costs no agent cooperation and cannot be got
 * wrong by a session that never reads its instructions.
 *
 * Live until one of three things is true:
 *
 *   - every decision carries an answer — the list is complete;
 *   - the human answered and there was nothing left on the list to ask, so
 *     that answer ended the questioning;
 *   - the human answered and the session has since come to rest without
 *     declaring anything more, which is the backstop for a grill abandoned
 *     part-way ("enough, build it").
 *
 * The gap between two questions is deliberately still live: the agent
 * thinking is part of the questioning, and the list is worth reading while
 * it does.
 */
export function agendaIsLive(agenda: Agenda, active: boolean): boolean {
  if (agenda.current >= agenda.decisions.length) return false;
  if (!agenda.spokenSince) return true;
  if (agenda.current === agenda.decisions.length - 1) return false;
  return active;
}

/** "4 of ~7" — the tilde because the list is allowed to grow and shrink. */
export function agendaCount(agenda: Agenda): string {
  return `${agenda.settled} of ~${agenda.decisions.length}`;
}

/** Why a session was revived, from its `runner_lost` (AFK-4414). */
export function runnerLostLine(p: Record<string, unknown>): string {
  if (p.restarted === true) return "revived: its runner died and afk restarted before it was brought back";
  if (p.cause === "runner_died") return "revived: its runner died while afk ran";
  // The hub's own moves (AFK-3602, AFK-9717) are no cell's doing.
  if (p.cause === "moved" && p.reason === "disk_full") return "revived in a new pod, after the session's disk filled";
  if (p.cause === "moved" && p.reason === "pressure") return "revived in a new pod, after it stalled under memory pressure";
  if (p.cause === "moved") return "revived in a new pod, after its cell moved it";
  if (p.cause === "oom_killed") return "revived in a new pod, after its pod ran out of memory";
  if (p.cause === "evicted") return "revived in a new pod, after its pod was evicted";
  if (p.kind === "cell_moved") return "revived in the new cell serving its client";
  return "revived: afk restarted and its process did not come through";
}
