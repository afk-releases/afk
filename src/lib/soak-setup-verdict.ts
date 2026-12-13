import type { CheckOutcome } from "./check-place/shared";
import { makeRules, redactText } from "./redaction";

/**
 * How a staging hub's run of afk's own setup reads each pod it asked for
 * (AFK-14021, `soak-setup.ts`): what the pod's setup did with the kept copy,
 * from the words the cell agent's `keep-copy` container and the hub's own
 * outcome print, and the tail of setup's output that names a failure. Pure,
 * for the suite.
 */

/** What `keep-copy` prints once it linked the kept copy from its image (`KEEP_LINKED` in cell-agent/templates.mts): the layout the run proves. */
export const LINKED = "[afk] linked the kept copy from its image on this node";
/** What `keep-copy` prints where the node mounted no image, so it copied the tree whole (`KEEP_UNMOUNTED`). */
export const UNMOUNTED = "[afk] the kept copy's image isn't mounted on this node";
/** What `keep-copy` prints where it copied the tree from the image (`KEEP_COPIED`), as a sandboxed cell does. */
export const COPIED = "[afk] copied the kept copy from its image on this node";
/** What the hub prints where setup ran from a kept copy (`setupTook` in cells/checks.ts): fetched from the agent where no line above says how. */
export const RESTORED = ", from the kept copy";
/** What the hub prints where the cell staged what setup made (`setupTook`). */
export const STAGED = "; what it made is kept once this landing lands";

/**
 * What a pod's setup did with the kept copy:
 * - `linked`: linked from its image, the layout that decides the run;
 * - `copied`: copied from its image, or `unmounted`, copied whole where the
 *   node mounted none;
 * - `fetched`: fetched from the agent, while it makes the image;
 * - `staged`: ran from nothing and staged what it made;
 * - `bare`: ran from nothing and staged nothing.
 */
export type SetupHow = "linked" | "copied" | "unmounted" | "fetched" | "staged" | "bare";

/** What a pod's setup did with the kept copy, read from its output. */
export function setupHow(output: string): SetupHow {
  return WORDS.find(([words]) => output.includes(words))?.[1] ?? "bare";
}

/** Each word a pod's output says of the kept copy, and what it means, in the order they're read: the agent's own words before the hub's line. */
const WORDS: [string, SetupHow][] = [
  [LINKED, "linked"],
  [UNMOUNTED, "unmounted"],
  [COPIED, "copied"],
  [RESTORED, "fetched"],
  [STAGED, "staged"],
];

/**
 * A failure that is staging's reach rather than the candidate's: the
 * registry, the cell's Zot mirror or the gateway out of reach, as pnpm, the
 * kubelet's pull or the cell's gateway word it. Run again, never failed.
 */
export const SETUP_NETWORK = /ERR_PNPM_META_FETCH_FAIL|ERR_PNPM_FETCH_|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|ErrImagePull|ImagePullBackOff|failed to pull|i\/o timeout|TLS handshake timeout|could not resolve host|temporary failure in name resolution|503 Service Unavailable|429 Too Many Requests/i;

/** What a pod came to, as a try reads it: on to the next pod, decided, or lost to staging. */
export type PodRead = { next: SetupHow } | { decided: "passed" } | { decided: "failed"; tail: string } | { lost: string };

/**
 * One pod's outcome as a try reads it. A pod that ran no setup to its end
 * (an error, a timeout, no room, the line losing it) is staging's, as is a
 * failure staging's reach words. A failed setup is the candidate's, whether
 * or not it linked: the agent rendered the pod it failed in. A passed one
 * decides the run only where it linked; any other leads to the next pod.
 */
export function readPod(o: Pick<CheckOutcome, "state" | "output" | "lineLost">): PodRead {
  const how = setupHow(o.output);
  if (o.lineLost) return { lost: `the line lost its pod: ${o.lineLost.why}` };
  if (o.state === "passed") return how === "linked" ? { decided: "passed" } : { next: how };
  if (o.state !== "failed") return { lost: `its pod ended ${o.state}: ${setupTail(o.output)}` };
  if (SETUP_NETWORK.test(o.output)) return { lost: `staging's reach: ${setupTail(o.output)}` };
  return { decided: "failed", tail: setupTail(o.output) };
}

/** A line that says what failed: an error code, `ERR_…`, an error or a failure. */
const FAILURE_LINE = /\b(E[A-Z]{3,}|ERR_[A-Z_]+|[Ee]rror|[Ff]ailed)\b/;

/** The line of a tail that says what failed, the first that names an error, else its last; empty for an empty tail. Pure, for the suite. */
export function failureLine(tail: string): string {
  const lines = tail.split("\n").filter((l) => l.trim());
  return (lines.find((l) => FAILURE_LINE.test(l)) ?? lines.at(-1) ?? "").trim();
}

const RULES = makeRules([]);
/**
 * How many of setup's own last lines a tail keeps: each is a detail line of
 * the soak's `soak:setup`, which a person reads on the delivery, and 8 hold
 * a failure's message and the frames under it, as pnpm's EROFS stack showed
 * (AFK-13976).
 */
export const TAIL_LINES = 8;
/**
 * The most characters a tail keeps: the soak load prints it as one JSON
 * string cut at 1,500 characters (`SETUP_LINE_CHARS`), and pnpm's paths
 * escape few of theirs, so 1,200 reach the hub whole.
 */
export const TAIL_CHARS = 1200;

/**
 * Setup's own last lines in a pod's output, past afk's notes on its cpu,
 * memory and time (`[afk] cpu:`, `[afk] memory:`, `[afk] setup took`), its
 * headings (`[afk] setup:`, `[afk] /repos/…`) and the check that follows,
 * which is `true`: where a failure says what failed.
 * Anything afk's patterns take for a secret is replaced.
 */
export function setupTail(output: string): string {
  const setup = output.split(/^\[afk\] check:$/m)[0];
  const lines = setup.split("\n").filter((l) => l.trim() && !/^\[afk\] (cpu|memory|setup took|setup ran|setup:$|\/repos\/)/.test(l));
  return redactText(lines.slice(-TAIL_LINES).join("\n").slice(-TAIL_CHARS), RULES).text;
}
