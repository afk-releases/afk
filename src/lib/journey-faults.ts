import { errorWords, utcMinute } from "./journey-fixes";
import { fitOnPlan } from "./title-cut";

/**
 * Which failed recordings of main are afk's own (AFK-5912), store-free: the
 * failure was in afk's steps or afk's place, not in the product's test, so
 * the fix is afk's and goes on afk's own list, never the recorded product's.
 * Read from the error a recording ended with (`recordOne`), so a failure
 * kept before this split reads the same way. AFK-5607, which records a
 * failed journey again once afk mends a cause, reads the same split.
 *
 * - **exception**: the recorder threw (`afk's recorder failed: …`).
 * - **clone**: afk couldn't clone the repo to record it.
 * - **kit**: afk's kit failed to load in the run, as its preload did in
 *   setup on 4 and 5 Nov 2026 (AFK-5330).
 * - **lost**: the run was lost where it ran: no result came back and the
 *   place ended it error, interrupted or passed (lost to the line, its tree
 *   never reached the pod, a cell agent too old to hand it back).
 *
 * Everything else is the product's: its test failed or timed out, a need
 * or its setup failed, or its declarations don't record.
 */
export type AfkFault = "exception" | "clone" | "kit" | "lost";

export const RECORDER_FAILED = "afk's recorder failed: ";
export const CLONE_FAILED = "afk couldn't clone ";
/** What `recordOne` says where no recording came back from where it ran, before the place's state. */
export const NOT_BACK = "its recording didn't come back from where it ran (it ";

/**
 * The longest a place's last word on a run runs where it introduces a log
 * (AFK-12358). It keeps a todo's wait line and its Inbox line one readable
 * line, while still holding the longest head the cell agent writes (a
 * service's exit or failed health check, its words and the instance's
 * name) and the ended instance's newest log line after it: twice the 300 a
 * line with no log keeps, on tech lead AFK-12974's terms on AFK-12358.
 */
export const LAST_WORD_CHARS = 600;

/**
 * A place's last word on a run, in one line: its last `[afk]` line, cut to
 * 300 characters, or null where it has none. Where that line introduces a
 * log with a closing colon, as a check service's "the last lines the
 * instance that ended logged:" does (AFK-12358), the log's lines after it
 * follow, joined by " · ", and past {@link LAST_WORD_CHARS} the log's oldest
 * characters go behind "…", so its newest line, the error most often, stays;
 * the head is cut only where it alone passes the bound.
 */
export function lastWord(output: string): string | null {
  const lines = output.split("\n").map((l) => l.trim());
  let at = lines.length - 1;
  while (at >= 0 && !lines[at].startsWith("[afk]")) at--;
  if (at < 0) return null;
  const head = lines[at].replace(/^\[afk\]\s*/, "");
  if (!head.endsWith(":")) return head.slice(0, 300);
  const log = lines.slice(at + 1).filter(Boolean).join(" · ");
  const room = LAST_WORD_CHARS - head.length - 1;
  if (!log || room < 2) return head.slice(0, LAST_WORD_CHARS);
  return `${head} ${log.length <= room ? log : `…${log.slice(-(room - 1))}`}`;
}

/** The first line of a run no recording came back from (`recordOne`): the place's state, then its last word with the log it introduces, and one colon before the tail (AFK-12358). */
export function notBackLine(ended: string, output: string): string {
  const said = lastWord(output);
  return `${NOT_BACK}${ended})${said ? `: ${said}` : ""}${said?.endsWith(":") ? "" : ":"}`;
}

export function afkFaultOf(error: string | null | undefined): AfkFault | null {
  const e = error ?? "";
  if (e.startsWith(RECORDER_FAILED)) return "exception";
  if (e.startsWith(CLONE_FAILED)) return "clone";
  if (/Cannot find module '\/afk-kit\//.test(e)) return "kit";
  if (e.startsWith(NOT_BACK) && /^(error|interrupted|passed)\)/.test(e.slice(NOT_BACK.length))) return "lost";
  if (e.startsWith("its run came back from its cell without what it read") || e.startsWith("its terminal's output didn't come back from its cell")) return "lost";
  return null;
}

/** Each cause, as a line on a todo says it. */
export const FAULT_WORDS: Record<AfkFault, string> = {
  exception: "afk's recorder threw",
  clone: "afk couldn't clone the repo to record it",
  kit: "afk's kit failed to load in the run",
  lost: "the run was lost where it ran, by afk's line or its cell",
};

/** The line afk's own todo for a cause is found by. */
export function faultLine(fault: AfkFault): string {
  return `- **afk's recorder fault:** ${fault}`;
}

/**
 * An exception's words with nothing of the recorded product's: every path
 * and every quoted string cut, and each name given cut too, since an
 * exception names the files it met, which sit under the product's slug.
 */
export function bareException(error: string, names: readonly string[]): string {
  let said = errorWords(error.startsWith(RECORDER_FAILED) ? error.slice(RECORDER_FAILED.length) : error);
  said = said.replace(/'[^']*'|"[^"]*"/g, "…").replace(/(?:[A-Za-z]:)?\/[^\s,;]+/g, "…");
  for (const n of names.filter((x) => x.length >= 2)) said = said.split(n).join("…");
  return said;
}

/**
 * A failure's dated line on afk's own todo. A recording of afk names its
 * journey as the product's fix todo does; one of another product names only
 * the recording's id, which an afk session reads in the store, and no
 * product, repo, journey, path or output of it (AFK-5912).
 */
export function faultFailureLine(at: Date, f: { fault: AfkFault; recording: string; error: string; own: { ref: string; sha: string } | null; names: readonly string[] }): string {
  if (f.own) return `- ${utcMinute(at)}: ${f.own.ref} at \`${f.own.sha.slice(0, 12)}\`, recording \`${f.recording}\`: ${errorWords(f.error)}`;
  const detail = f.fault === "exception" ? `: ${bareException(f.error, f.names)}` : f.fault === "lost" ? `: ${lostState(f.error)}` : "";
  return `- ${utcMinute(at)}: recording \`${f.recording}\` of another product${detail}`;
}

/** The place's state a lost run ended in, as `recordOne` said it. */
function lostState(error: string): string {
  const m = error.startsWith(NOT_BACK) ? /^(\w+)\)/.exec(error.slice(NOT_BACK.length)) : null;
  return m ? `it ended ${m[1]} with no recording` : "it came back without what it read";
}

/** afk's own todo for a cause, as its first failure files it, its title measured with afk's own ref prefix. */
export function faultFiling(fault: AfkFault, tier: 1 | 3, line: string, prefix: string): { title: string; body: string; criteria: string } {
  const first =
    tier === 1
      ? "**Tier 1 under the Balance standard, scored by afk's journey recorder:** a release that can't finish: a production step reads `journeys-accepted` for a journey this cause left with no recording to accept."
      : "**Tier 3 under the Balance standard:** a journey this cause left unrecorded holds no release.";
  return {
    title: fitOnPlan("Fix afk's journey recorder failing recordings of main: ", FAULT_WORDS[fault], "", prefix),
    body: [
      first,
      "",
      `Filed by afk's journey recorder (AFK-5912): a recording of main failed in afk's own steps, not in the product's test, so the fix is afk's and no product's list holds it. This todo keeps every such failure with this cause: each adds a dated line below. A recording of another product is named only by its id, which \`journey_recordings\` holds.`,
      "",
      faultLine(fault),
      "",
      "**Done when** afk's recorder no longer fails recordings this way.",
      "",
      "**Failures**",
      line,
    ].join("\n"),
    criteria: `1. afk's recorder no longer fails recordings of main this way: ${FAULT_WORDS[fault]}.`,
  };
}

/** Causes afk mended, by what their error says: what the line on an old fix todo names. */
const MENDED: { fault: AfkFault; says: RegExp; mended: string }[] = [
  { fault: "exception", says: /EXDEV/, mended: "the clip moved across disks with a rename, mended in afk be404f2 (AFK-5905)" },
  { fault: "kit", says: /afk-kit\/preload/, mended: "the kit's preload ran in setup, where the kit isn't mounted, mended in afk d9ce410 (AFK-5330)" },
];

/** What mends one failure: a known cause's commit, else that afk's own list keeps it since AFK-5912. */
export function mendOf(fault: AfkFault, error: string): string {
  return MENDED.find((m) => m.fault === fault && m.says.test(error))?.mended ?? `${FAULT_WORDS[fault]}, which afk's own list keeps since AFK-5912`;
}

/** The marker the platform's line on an old fix todo carries, so it is written once. */
export const AFK_FAULTS_MARK = "were in afk's own steps, not this product's";

/**
 * The platform's line on a product's fix todo that holds afk's faults
 * (AFK-5912, criterion 2): when each was, what afk's cause was and what
 * mends it, and whether any failure was the product's own.
 */
export function afkFaultsLine(at: Date, failures: readonly { endedAt: string; fault: AfkFault; error: string }[], all: boolean): string {
  const when = failures.map((f) => utcMinute(new Date(f.endedAt)).replace(" UTC", ""));
  const whens = when.length < 2 ? when.join("") : `${when.slice(0, -1).join(", ")} and ${when.at(-1)}`;
  const mends = [...new Set(failures.map((f) => mendOf(f.fault, f.error)))];
  const tail = all ? "None of this todo's failures is this product's work to fix." : "The other failures above are this product's own.";
  return `- ${utcMinute(at)}: afk's journey recorder: the failures at ${whens} UTC ${AFK_FAULTS_MARK}: ${mends.join("; ")}. ${tail}`;
}
