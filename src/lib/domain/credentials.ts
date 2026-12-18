/* ---------- credentials: what a job is handed at spawn ---------- */

import { ALTITUDE_JOBS, ROLE_LABEL, TODO_SESSION_MODES } from "./jobs";

/**
 * The session jobs a product's credential can reach (AFK-438): every session
 * job on a product, which is all of them but the client altitude's own, a
 * click op's driver, which is handed no credential: a key goes into a page
 * through afk's code alone (AFK-10220, the Security standard's *Click ops*),
 * afk's go-ahead check, which reads and answers alone (AFK-10942), and a
 * filed conversation's reader, at a client, which records what it read (AFK-14297).
 */
export const SESSION_CREDENTIAL_JOBS = [
  ...TODO_SESSION_MODES,
  ...(ALTITUDE_JOBS.filter((j) => j !== "click_op" && j !== "go_ahead" && j !== "conversation") as Exclude<(typeof ALTITUDE_JOBS)[number], "click_op" | "go_ahead" | "conversation">[]),
];

/**
 * What else a credential can reach (AFK-1934): afk's own server, where no
 * session is ever handed it. `alert_poll` is the key an alert source is read
 * with, kept there when it reaches more than its product (a monitoring
 * account's key that reads another product's monitors, say), since a session's
 * pod holds every file its job is given.
 */
export const SERVER_CREDENTIAL_JOBS = ["alert_poll"] as const;

/**
 * Every job a credential can reach, in the order the Credentials card draws
 * its checkboxes: the builders first, afk's server last.
 */
export const CREDENTIAL_JOBS = [...SESSION_CREDENTIAL_JOBS, ...SERVER_CREDENTIAL_JOBS] as const;

export type CredentialJob = (typeof CREDENTIAL_JOBS)[number];

export function isCredentialJob(value: unknown): value is CredentialJob {
  return CREDENTIAL_JOBS.includes(value as CredentialJob);
}

export const CREDENTIAL_JOB_LABEL: Record<CredentialJob, string> = {
  do: "Do",
  explore: "Explore",
  architecture: "Codebase pass",
  ux: "UX pass",
  verify: "Verify",
  ...ROLE_LABEL,
  alert_poll: "afk's alert poll",
};

/** Which Credentials card a credential check reads, and a paste slot writes: the ask's product's, or its client's. */
export type CredentialScope = "product" | "client";

export const CREDENTIAL_SCOPES = ["product", "client"] as const satisfies readonly CredentialScope[];

/** A slot for a key: saved to the Credentials card, reaching its jobs, and only the Dos of `todos` where it names any (AFK-1780). */
export interface AskKeyPaste {
  name: string;
  scope: CredentialScope;
  jobs: CredentialJob[];
  /** Todo refs, on the ask's product: the key reaches their Dos and those Dos' Verifies alone from the moment it is saved. */
  todos?: string[];
  plain?: never;
}

/**
 * One credential file (AFK-438) and its reach: the environment variable a
 * spawn is given, pointing at `filePath`, for every session whose job is in
 * `jobs`. It belongs to a product, or to a client and so to every product
 * that client owns (AFK-607): exactly one of `productId` and `clientId` is
 * set. A variable reaches a job at most once on any product, counting its
 * client's credentials, so each spawn's environment is unambiguous.
 *
 * The file is written from the owner's page at mode 600 and never read back
 * by afk: only its path reaches a child. `filePath` stays server-side;
 * `CredentialView` is what a browser sees.
 */
export interface Credential {
  id: string;
  productId: string | null;
  clientId: string | null;
  envVar: string;
  jobs: CredentialJob[];
  /**
   * The todos whose Dos alone it reaches, by id (AFK-1780). Empty, it reaches
   * its jobs on every session; naming any, it is a product's, reaches only
   * Do, and a Do gets it only where its todo is among them, as does that
   * Do's Verify, which reruns its proof (AFK-1893).
   */
  todos: string[];
  filePath: string;
  /** When the file was last written: at add, and at each replace. */
  writtenAt: string;
  createdAt: string;
  /**
   * When afk retired it (AFK-11139): the last open todo it named closed, so
   * it reaches no session. It keeps naming its todos, as the record of what
   * the key was for, and its content, until a person removes it or the ops
   * manager retires it. Null on every other row.
   */
  retiredAt: string | null;
  /** A write of the row and its copies still under way, and when it was taken (AFK-12591): absent on every other row. */
  change?: { what: CredentialChange; at: string };
}

/**
 * A write of a credential's row whose copies in OpenBao are still being
 * written or deleted (AFK-12591), recorded on the row by the write that takes
 * it, and cleared once the copies follow: an add, a change of reach from
 * `from`, or a Remove. A write with new content (an add, Replace file, a
 * change of reach with content) names `staged`, the segment the content was
 * put in first, under no job's name, so a cut one is finished from it. While
 * a row of an owner's variable carries one, every other write of that
 * variable is refused, since a copy's path carries no row's tag
 * (`refPathForJob`); one a restart cut is finished from what it records
 * (`finishCredentialChange`).
 */
export type CredentialChange = { kind: "add"; staged: string } | { kind: "move"; from: CredentialReach; staged?: string } | { kind: "remove" };

/** The words a write refused for a change of its variable still under way gives (AFK-12591), in `ReachMoved`'s manner. */
export function variableChanging(envVar: string): string {
  return `${envVar} is being changed on the Credentials card just now, so nothing was changed: reload the card and try again in a minute.`;
}

/**
 * A credential as its card draws it: what it reaches, never where or what it
 * holds. Its todos by ref. `retired` where it reaches nothing because every
 * todo it names has closed (AFK-11139): stamped `retiredAt` at the last
 * close, or a row from before that whose todos all closed since.
 */
export type CredentialView = Omit<Credential, "filePath" | "productId" | "clientId" | "change"> & { retired: boolean };

/** What a row reaches, as `moveCredentialReach` reads and writes it: its jobs, its todos (ids, or refs in a `to`) and its retirement. */
export type CredentialReach = Pick<Credential, "jobs" | "todos" | "retiredAt">;

/** A guarded reach write: the row as it moved, or as it was held where it no longer held `from` (null where it is gone). */
export type ReachMove = { moved: Credential } | { held: Credential | null };

/**
 * A change of reach whose copies failed to follow it (AFK-12590): whose
 * variable it was, the row's reach as the change read it and as it wrote
 * it, the jobs and todos whose copies it deleted before it stopped, and the
 * todos it added whose copies it never wrote.
 */
export interface FailedReach {
  of: Pick<Credential, "productId" | "clientId" | "envVar">;
  before: CredentialReach;
  after: CredentialReach;
  deleted: { jobs: CredentialJob[]; todos: string[] };
  unwritten: string[];
}

/** A settled row as it is (null where it is gone), and the reach of each other row of its owner and variable, whose copies share its paths. */
export type SettledRow = { row: Credential | null; others: Pick<Credential, "jobs" | "todos">[] };

/** Where a failed change leaves a row: its jobs and todos, and live (false), retired now (true) or retired since that stamp. */
export type SettledReach = { jobs: CredentialJob[]; todos: string[]; retired: boolean | string };

/**
 * Where a row whose change of reach failed settles, from the row as it now
 * is and the todos that are open (AFK-12590). Where the row moved only by
 * closes, or not at all, the change is undone: the reach before it, less
 * every todo now closed, whether its close met the row or not, so a reopened
 * todo is handed nothing (AFK-11139). A row a close's lapse retired, its
 * todos all closed, moved only by closes too. Where another change moved it,
 * that change stands, less only the todos this change added whose copies it
 * never wrote. Either way the row names no copy the change deleted or never
 * wrote, since a row naming todos hands every Do on it its first todo's copy
 * and a job's session its job's: it comes off the row, and a row left
 * reaching nothing is retired as it stood. A retired row stays retired.
 */
export function settledReach(now: CredentialReach, failed: FailedReach, open: (todoId: string) => boolean): SettledReach {
  if (movedOnlyByCloses(now, failed.after, open)) return undone(failed.before, failed.deleted, open);
  const todos = now.todos.filter((t) => !failed.unwritten.includes(t));
  if (now.retiredAt || todos.length === now.todos.length) return { jobs: now.jobs, todos: now.todos, retired: now.retiredAt ?? false };
  return todos.some(open) ? { jobs: now.jobs, todos, retired: false } : { jobs: now.jobs, todos: now.todos, retired: true };
}

/** Whether only closes moved the row since the change wrote `after`: its jobs the same, its todos `after`'s less closed ones, and retired only with every todo closed. */
function movedOnlyByCloses(now: CredentialReach, after: CredentialReach, open: (todoId: string) => boolean): boolean {
  if (now.jobs.length !== after.jobs.length || now.jobs.some((j, i) => j !== after.jobs[i])) return false;
  if (!isSubsequence(now.todos, after.todos)) return false;
  if (after.todos.some((t) => !now.todos.includes(t) && open(t))) return false;
  return now.retiredAt === null || (now.todos.length > 0 && !now.todos.some(open));
}

/** The reach before the change, less every todo closed since and every todo or job whose copy the change deleted, retired as it stood where nothing would stay. */
function undone(before: CredentialReach, deleted: FailedReach["deleted"], open: (todoId: string) => boolean): SettledReach {
  if (before.retiredAt) return { jobs: before.jobs, todos: before.todos, retired: before.retiredAt };
  if (before.todos.length > 0) {
    const todos = before.todos.filter((t) => open(t) && !deleted.todos.includes(t));
    return { jobs: before.jobs, todos: todos.length > 0 ? todos : before.todos, retired: todos.length === 0 };
  }
  const jobs = before.jobs.filter((j) => !deleted.jobs.includes(j));
  return { jobs: jobs.length > 0 ? jobs : before.jobs, todos: [], retired: jobs.length === 0 };
}

/** Whether `part` is `whole` with some items taken out, the rest in order. */
function isSubsequence(part: readonly string[], whole: readonly string[]): boolean {
  let i = 0;
  for (const item of whole) if (i < part.length && part[i] === item) i++;
  return i === part.length;
}
