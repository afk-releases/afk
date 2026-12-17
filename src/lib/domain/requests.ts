import type { TodoNeed } from "./todos";

/**
 * A request (AFK-14295, part B of AFK-14150's plan): what work needs from a
 * team outside afk, to know or to have done, and why. It is a fourth hold
 * beside the ask, the trust todo and the linked todo (`TodoHold`): a todo
 * on the list of the product whose work first needs it, never Do work,
 * which any open work on the client's products may need through
 * `todo_needs`. A session writes it with `file_request`, through a judge;
 * afk never writes the message, picks the channel or names the sender.
 */

/** To know: closes on an answer in words. To have done: closes on word that it is done. */
export type RequestKind = "know" | "have_done";

export const REQUEST_KINDS = ["know", "have_done"] as const satisfies readonly RequestKind[];

/** The pill's word for each kind. */
export const REQUEST_KIND_WORD: Record<RequestKind, string> = { know: "To know", have_done: "To have done" };

/** One thing we already know, with where it comes from: a document, a path in a repo, an earlier answer. */
export interface KnownLine {
  line: string;
  source: string;
}

/**
 * How a request closed: answered in full (done), the team's no (won't do,
 * with their reason), by itself once no open work needed it (won't do), or
 * withdrawn by a session that closed the issue afk filed for it (won't do).
 */
export type RequestClosing = "answered" | "no" | "unneeded" | "withdrawn";

/** What a request holds beside its todo, kept on the todo's `request` column. */
export interface TodoRequest {
  teamId: string;
  kind: RequestKind;
  need: string;
  why: string;
  known: KnownLine[];
  /** A hard date the team itself set, with where it was set; null where none, and Plan's schedule gives the date. */
  neededBy: { date: string; source: string } | null;
  /** The unmanaged product the request is about, where it names one the team runs. */
  about: string | null;
  /**
   * On the tracker route, the linked todo standing for the issue afk filed
   * in that product's tracker (`fileUpstream`): filing it raised the
   * request, and its close moves the request (`upstream/follow.ts`).
   */
  linkedTodoId: string | null;
  /** How it closed, why in words where the team gave a reason or the answer came from somewhere, and when. Null while open, and again once reopened. */
  closed: { how: RequestClosing; reason: string | null; at: string } | null;
}

/** The most of each part of a request: a need is a sentence or two, not a brief. */
export const REQUEST_LIMITS = { title: 200, need: 1000, why: 2000, knownLine: 500, source: 300, known: 20, for: 20 } as const;

/** A request as its page draws it: the hold's own pieces, read for the reader. */
export interface RequestView {
  kind: RequestKind;
  need: string;
  why: string;
  known: KnownLine[];
  /** Its team, with the path of the team's record and who holds it; null where the team has been removed. */
  team: { id: string; name: string; href: string; holder: string | null } | null;
  /**
   * When it is needed: now where a Do on waiting work is parked on it, else
   * a hard date the team set, else the earliest start Plan's schedule gives
   * the waiting work; null where none of those is known. `work` names the
   * waiting work only where it is on the request's own list.
   */
  neededBy: { now: true; work: string | null } | { date: string; set: "team"; source: string } | { date: string; set: "plan"; work: string | null } | null;
  /** On the tracker route, the linked todo as a need whose issue `IssueThread` draws, with when afk filed it. */
  tracker: { need: TodoNeed; filedAt: string } | null;
  closed: TodoRequest["closed"];
}
