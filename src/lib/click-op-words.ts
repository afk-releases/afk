import type { ClickOpRun } from "./domain/click-ops";

/**
 * What both older-agent refusals say of the cell's agent (AFK-10818,
 * AFK-12227): it upgrades itself within minutes, so a Try again can pass,
 * and `refusalRetries` reads a refusal carrying it as one (AFK-12288).
 */
export const AGENT_UPGRADES =
  "The cell's agent upgrades itself to the afk-cell chart this hub names, usually within minutes of a delivery to the hub, so try again shortly; a fence delivery doesn't bring a newer agent";

/**
 * Whether a refused run invites a Try again (AFK-12288): a code-back run
 * whose code went, which ends refused where the code didn't reach the run
 * or the platform didn't take it, or a run refused for its cell's older
 * agent. Every other refusal would meet the same refusal again, so its
 * pane offers only Do it myself (AFK-11330).
 */
export function refusalRetries(run: Pick<ClickOpRun, "state" | "why" | "device">): boolean {
  if (run.state !== "refused") return false;
  return !!run.device?.codeSentAt || !!run.why?.includes(AGENT_UPGRADES);
}

/**
 * A run's stored why as the sentence its band shows (AFK-12288): a capital
 * first letter and one closing full stop, however it was stored. afk keeps
 * its own lowercase name at the head of a sentence, as everywhere it is
 * written.
 */
export function whySentence(why: string | null): string {
  const t = (why ?? "").trim();
  if (!t) return "";
  const head = /^afk\b/.test(t) ? t : `${t[0].toUpperCase()}${t.slice(1)}`;
  return /[.!?]$/.test(head) ? head : `${head}.`;
}

/**
 * Why a real platform's driver doesn't start in a cell whose agent predates
 * the closed variant (AFK-10222), as the click op's pane shows it to the
 * approver. A hub running this check already names the chart that closes
 * variants, so only the agent's own upgrade is left: a fence delivery brings
 * no newer agent (AFK-10818).
 */
export function olderAgentWhy(platform: string): string {
  return `afk starts no driver on ${platform} in a cell whose agent doesn't yet keep a driver's egress to its own hosts. ${AGENT_UPGRADES}`;
}

/**
 * Why afk starts no code-back run (AFK-11666) in a cell whose agent didn't
 * say it takes the code, in the words its pane shows (AFK-12227).
 */
export function codeBackAgentWhy(cell: string, provider: string): string {
  return `The agent in ${cell} is older than sign-ins that hand a code back, so it can't take the code ${provider}'s sign-in hands you. ${AGENT_UPGRADES}.`;
}

/** Why a device-code run doesn't start over one a restart cut off whose pod afk couldn't stop, as its pane shows the refused press. */
export const OLD_RUN_UNSTOPPED = "afk couldn't reach the cell to stop the run before this one, so it started no second run beside it. Try again in a minute.";

/** A wait in whole minutes, as a device-code run's words give it. */
const runMinutes = (ms: number) => `${Math.max(1, Math.round(ms / 60_000))} min`;

/**
 * A device-code run's own words for its wait on its cell (AFK-11330), kept
 * in the run's `why` while it is still starting, which its pane reads as
 * waiting: for room in the cell's checks namespace (a full quota, or a
 * create that lost the quota's write to another), or for the cell's own
 * webhook to admit the pod. Never a check's notes or the cell's own text,
 * which go to the log.
 */
export function runWaitWhy(on: "room" | "unanswered", ms: number): string {
  return on === "room"
    ? `The cell has no room for the run's pod yet, so afk asks again as room frees, for up to ${runMinutes(ms)}. The sign-in code shows once the run starts.`
    : `The cell hasn't admitted the run's pod yet, so afk asks again, for up to ${runMinutes(ms)}. The sign-in code shows once the run starts.`;
}

/** Why a device-code run ended lost after waiting out its bound on its cell (AFK-11330), as its lost band shows it, capitalised and closed. */
export function runWaitEndWhy(on: "room" | "unanswered", ms: number): string {
  return on === "room"
    ? `the cell had no room for the run's pod for ${runMinutes(ms)}, so no code showed. Your approval stands`
    : `the cell didn't admit the run's pod for ${runMinutes(ms)}, so no code showed. Your approval stands`;
}

/**
 * What `await_sign_in` answers a driver whose browser isn't up yet
 * (AFK-12824): its Chrome starts on its first browser call, so afk can't
 * open the sign-in page until the driver has made one.
 */
export function noBrowserYet(platform: string, signIn: string): string {
  return `Your browser isn't open yet, so afk can't open ${platform}'s sign-in page for you. Call browser_navigate with the url ${signIn} now, then call await_sign_in again.`;
}

/** Why a run stops where afk can't open the platform's sign-in page in the driver's browser (AFK-12824), as its pane shows it. */
export function signInUnopenedWhy(platform: string): string {
  return `afk couldn't open ${platform}'s sign-in page in the driver's browser, so it stopped before you signed in`;
}
