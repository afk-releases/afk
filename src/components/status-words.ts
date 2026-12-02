import { format } from "date-fns/format";
import { isSameDay } from "date-fns/isSameDay";
import type { HeldFlag } from "@/lib/domain/chrome-status";
import { noRoomWords, pausedWords, possessive } from "@/lib/hold-words";
import { meterPoints } from "@/lib/limit-share";
import { METER_GUARD_POINTS, meterCatchUp, meterNoun, meterWindows } from "@/lib/meter-words";

/**
 * The status bar's words (AFK-1274): the Working pill's count, and what the
 * Held pill and its menu say about each thing holding work back. Pure, so
 * the words are tested apart from the menus that show them. A hold a queued
 * card or Overview also names is said in `hold-words.ts`'s words (AFK-1111).
 */

/** The Working pill: `7 working`. */
export function workingLabel(count: number): string {
  return `${count} working`;
}

/** A Held block: what is held and what waits, and where to change it. */
export interface HeldWords {
  title: string;
  body: string;
  links: { href: string; label: string }[];
}

const CELLS = { href: "/settings#cells", label: "Settings › Cells" };
const ACCOUNTS = { href: "/settings#model-accounts", label: "Open Settings › Model accounts" };

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Refs as a sentence names them: `LIB-3 and BAR-100`, `A, B and 4 more`. */
export function refList(refs: string[]): string {
  if (refs.length <= 3) return refs.length <= 1 ? (refs[0] ?? "") : `${refs.slice(0, -1).join(", ")} and ${refs.at(-1)}`;
  return `${refs.slice(0, 2).join(", ")} and ${refs.length - 2} more`;
}

/** When, as a block says it: `11:40` today, `Fri 17 Oct at 11:40` otherwise. */
function when(at: string, now: Date): string {
  const d = new Date(at);
  return isSameDay(d, now) ? format(d, "HH:mm") : format(d, "EEE d MMM 'at' HH:mm");
}

/** `181 queued todos wait`, or nothing where none do. */
function waits(waiting: number, until = ""): string {
  if (waiting === 0) return "";
  return ` ${plural(waiting, "queued todo")} ${waiting === 1 ? "waits" : "wait"}${until}.`;
}

/** What the Held pill says of one thing, where it is the only one. */
export function heldShort(flag: HeldFlag): string {
  switch (flag.kind) {
    case "paused":
      return flag.waiting > 0 ? `${flag.cell} paused · ${flag.waiting} waiting` : `${flag.cell} paused`;
    case "over":
      return `${flag.cell} over its ceiling`;
    case "account":
      if (flag.pool) return `${possessive(flag.pool.name)} accounts all out of room`;
      if (flag.stop !== null) return `${flag.account} stopped`;
      if (flag.limit === "ceiling") return `${flag.account} at its ceiling`;
      return flag.limit === "credits" ? `${flag.account} out of credits` : `${flag.account} at its weekly limit`;
    case "holder":
      return flag.refs.length === 1 ? `${flag.refs[0]} needs an account` : `${flag.refs.length} need an account`;
    case "no-room":
      return `${flag.cell}'s ceiling is 0`;
    case "pace":
      return "Every pace spent for the last 7 days";
    case "meter": {
      const read = { accounts: flag.accounts, seats: flag.seats ?? 0 };
      if (flag.room) return `${flag.client}'s ${meterNoun(read)} would run low`;
      return `${flag.client} ${meterPoints(flag.ahead)} ahead of ${meterWindows(read)}`;
    }
    case "incident":
      return `Incident ${flag.ref} waiting`;
  }
}

/** The Held pill: the one thing it holds, or how many. Null while nothing is held. */
export function heldLabel(flags: HeldFlag[]): string | null {
  if (flags.length === 0) return null;
  return flags.length === 1 ? heldShort(flags[0]) : `${flags.length} holding work back`;
}

/** One block of the Held menu. */
export function heldWords(flag: HeldFlag, now: Date = new Date()): HeldWords {
  switch (flag.kind) {
    case "paused": {
      const how =
        flag.strength === "todos" ? "after running todos finish" : flag.strength === "turn" ? "after the current turn" : "at once";
      const who = flag.by ? `Paused by ${flag.by}` : "Paused";
      const running =
        flag.live > 0
          ? ` ${plural(flag.live, "Do slot")} ${flag.live === 1 ? "is" : "are"} still held.`
          : flag.strength === "todos"
            ? " Those have finished, so nothing is working."
            : " Nothing is working.";
      return {
        title: pausedWords(flag.cell),
        body: `${who} at ${when(flag.at, now)}, ${how}.${running}${waits(flag.waiting, " until you resume it")}`,
        links: [{ ...CELLS, label: `Resume in ${CELLS.label}` }],
      };
    }
    case "over": {
      const finish = flag.live - flag.ceiling + 1;
      return {
        title: `${flag.cell} is over its ceiling`,
        body: `${plural(flag.live, "Do slot")} ${flag.live === 1 ? "is" : "are"} held against a ceiling of ${flag.ceiling}, so nothing new starts until ${finish} of them free.`,
        links: [{ ...CELLS, label: `Change the ceiling in ${CELLS.label}` }],
      };
    }
    case "account": {
      const verb = flag.refs.length === 1 ? "waits" : "wait";
      if (flag.pool) {
        const back = flag.pool.backAt ? `, first ${flag.account} on ${format(new Date(flag.pool.backAt), "EEE d MMM 'at' HH:mm")}` : "";
        return {
          title: `${possessive(flag.pool.name)} model accounts are all out of room`,
          body: `All ${flag.pool.size} accounts in the pool are out of usage, at their ceiling or stopped, so ${refList(flag.refs)} ${verb} until one comes back${back}.`,
          links: [ACCOUNTS],
        };
      }
      if (flag.stop === null) {
        const until = flag.resetsAt ? ` on ${format(new Date(flag.resetsAt), "EEE d MMM 'at' HH:mm")}` : "";
        // Named as its provider meters it, and a ceiling as a ceiling (AFK-10677).
        if (flag.limit === "credits") {
          return { title: `${flag.account} is out of credits`, body: `${refList(flag.refs)} ${verb} for its credits to reset${until}.`, links: [ACCOUNTS] };
        }
        return {
          title: flag.limit === "ceiling" ? `${flag.account} is at its ceiling` : `${flag.account} has reached its weekly limit`,
          body: `${refList(flag.refs)} ${verb} for this model account to reset${until}.`,
          links: [ACCOUNTS],
        };
      }
      // A line that opens on the account's name keeps the name as it is written.
      const stop = flag.stop.startsWith(flag.account) ? flag.stop : `${flag.stop[0].toUpperCase()}${flag.stop.slice(1)}`;
      return {
        title: `${flag.account} is stopped`,
        body: `${stop}. ${refList(flag.refs)} ${verb} for it.`,
        links: [ACCOUNTS],
      };
    }
    case "holder": {
      const one = flag.refs.length === 1;
      return {
        title: one
          ? `${flag.refs[0]} needs a model account its owner may use`
          : `${flag.refs.length} todos need a model account their owner may use`,
        body: `${one ? "The" : `${refList(flag.refs)}: their`} pool has no account that serves ${one ? "the todo's" : "their"} owner, since every subscription in it is someone else's, so ${one ? "it waits" : "they wait"} until the pool holds one that does or the work goes to a subscription's holder.`,
        links: flag.clients.map((c) => ({ href: `/c/${encodeURIComponent(c.slug)}/settings`, label: `Open ${c.name}'s Settings` })),
      };
    }
    case "no-room":
      return {
        title: noRoomWords(flag.cell),
        body: `${waits(flag.waiting).trim()}`,
        links: [{ ...CELLS, label: `Change the ceiling in ${CELLS.label}` }],
      };
    case "pace":
      return {
        title: "Nothing is starting: each product with work waiting has spent a week at the pace over the last 7 days",
        body: `${waits(flag.waiting, " for a pace to free up").trim()}`,
        links: [{ href: "/plan", label: "Open the Plan" }],
      };
    case "meter": {
      const one = flag.refs.length === 1;
      const read = { accounts: flag.accounts, seats: flag.seats ?? 0 };
      // A flag from the release before names no account it waits on, and read subscriptions alone (AFK-10678).
      const when = flag.when ?? "another subscription is usable again";
      return {
        title: `${flag.line[0].toUpperCase()}${flag.line.slice(1)}`,
        body:
          `${refList(flag.refs)} ${one ? "waits" : "wait"} until ` +
          (flag.room
            ? `the spend slows or ${when}.`
            : `${meterCatchUp(read)} up to within ${meterPoints(flag.points ?? METER_GUARD_POINTS)}.`) +
          (flag.started?.length ? ` ${refList(flag.started)} started anyway, as tier-1 upkeep.` : ""),
        links: [ACCOUNTS],
      };
    }
    case "incident":
      return {
        title: `${flag.ref} is an incident and hasn't started`,
        body: `Marked at ${when(flag.markedAt, now)}. Why it waits: ${flag.line}.`,
        links: [{ href: `/p/${encodeURIComponent(flag.slug)}/plan`, label: "Open the Plan" }],
      };
  }
}
