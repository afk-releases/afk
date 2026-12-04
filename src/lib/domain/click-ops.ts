/**
 * Click ops' types and values (AFK-10219 and the click ops plan): the op an
 * ask carries, its sign-in, approvers, script, Terraform and approval, and
 * its runs, presses, stops, plan reading and device sign-in. Moved out of
 * `todos.ts` (AFK-12440).
 */

import type { AskKeyPaste, CredentialJob } from "./credentials";
import type { RoleScope, SessionJob } from "./jobs";

/**
 * Where an AWS click op's run signs in (AFK-10227): its IAM Identity Center
 * start URL and region, and the account and permission set its script acts
 * in, each shown before Approve.
 */
export interface ClickOpAws {
  startUrl: string;
  region: string;
  accountId: string;
  role: string;
}

/**
 * How a click op signs in (AFK-10219, decision 8): `none` where afk already
 * holds a key of its own for the platform, `device_code` from the named
 * provider for a run (part 6, AFK-10223), `screen` for the person signing in
 * on afk's browser (part 3). Approve takes `CLICK_OP_SIGN_INS_TAKEN` alone:
 * no todo has lifted `none` (AFK-10225 closed without it), and afk itself
 * writes it only on a click op on its own Settings, which needs no sign-in.
 */
export type ClickOpSignIn = { kind: "none" } | { kind: "device_code"; provider: string; aws?: ClickOpAws } | { kind: "screen" };

export const CLICK_OP_SIGN_INS = ["none", "device_code", "screen"] as const satisfies readonly ClickOpSignIn["kind"][];

/**
 * The sign-ins Approve starts a click op on (AFK-11239): `device_code`'s run
 * (AFK-10223) and `screen`'s driver. The ops manager's brief and file_ask's
 * words offer these alone, and file_ask, show_ask_working and Approve refuse
 * a click op in afk's browser signed in another way.
 */
export const CLICK_OP_SIGN_INS_TAKEN = ["device_code", "screen"] as const satisfies readonly ClickOpSignIn["kind"][];

/** Whether Approve starts a click op signed in this way. */
export function signInTaken(kind: ClickOpSignIn["kind"]): kind is (typeof CLICK_OP_SIGN_INS_TAKEN)[number] {
  return (CLICK_OP_SIGN_INS_TAKEN as readonly string[]).includes(kind);
}

/**
 * The writes on afk's own Settings a click op may carry (AFK-10224, part 9
 * of the click ops plan): a product key's reach (the todos whose Dos alone
 * it reaches), a key's jobs, a key's removal, a client's cell, a model
 * account's models, a cell's resume, ending a session, one job's model
 * or effort at a level (AFK-12463), and a product's pace (AFK-11306). The
 * kill switch, record retention and the SIEM sink are never on it (decision
 * 32): they stay a person's presses on Settings.
 */
export const SETTINGS_WRITES = ["key_reach", "key_jobs", "key_removal", "client_cell", "account_models", "cell_resume", "session_end", "job_dial", "product_pace"] as const;

export type SettingsWriteKind = (typeof SETTINGS_WRITES)[number];

/**
 * One write on afk's own Settings, as a click op carries it (AFK-10224): what
 * it changes, by id, and the value it writes. Approve sends it from the
 * approver's own browser (`settings-call.ts`), and afk's code words its
 * effect from it and from the store (`settings-click-op.ts`), never from the
 * filer's words.
 */
export type SettingsWrite =
  | { write: "key_reach"; productId: string; credentialId: string; envVar: string; todos: string[] }
  | { write: "key_jobs"; scope: "product" | "client"; ownerId: string; credentialId: string; envVar: string; jobs: CredentialJob[] }
  | { write: "key_removal"; scope: "product" | "client"; ownerId: string; credentialId: string; envVar: string }
  | { write: "client_cell"; clientId: string; cellId: string | null }
  | { write: "account_models"; accountId: string; modelMap: Record<string, string> }
  | { write: "cell_resume"; cellId: string }
  | { write: "session_end"; sessionId: string }
  // One dial of one job's row on Settings › Models, at All clients, a client or a product; null clears it, so the level inherits again.
  | { write: "job_dial"; dial: "model" | "effort"; job: SessionJob; level: RoleScope; value: string | null }
  // A product's pace on its Plan, in dollars a day to the cent, or null to run it unpaced.
  | { write: "product_pace"; productId: string; usdPerDay: number | null };

/** What a click op on afk's own Settings says it does (AFK-10224, the design's desk-settings board), worded by `settings-click-op.ts`. */
export interface SettingsWords {
  /** What is true once it is done. */
  effect: string;
  /** The heading over before and after: "Who can use AWS_KEY". */
  diffLabel: string;
  rows: { text: string; change: "kept" | "added" | "removed" }[];
  /** Where on Settings it changes: "afk's Settings › Credentials › AWS_KEY". */
  changes: string;
  undo: string;
  /** The ask's one step, which afk words itself. */
  step: string;
}

/** The approver group a click op's Approve needs (decision 29): Production approvers, or Guardrail approvers for a held setting. */
export type ClickOpApprovers = "production" | "guardrail";

export const CLICK_OP_APPROVERS = ["production", "guardrail"] as const satisfies readonly ClickOpApprovers[];

/**
 * The script a device-code click op's run executes once signed in
 * (AFK-10223, part 6): a file of one of its product's repos at a commit on
 * that repo's main, which the hub reads and the run's pod mounts read-only.
 */
export interface ClickOpRunScript {
  repo: string;
  commit: string;
  path: string;
}

/**
 * The delivery a device-code click op carries out (AFK-10226, part 7a of
 * the click ops plan): a terraform-job target whose root signs in by device
 * code, its root's directory and pinned list of changes, and the delivery
 * whose execute filed it and waits on its run. The run's `path` is the
 * root's directory.
 */
export interface ClickOpTerraform {
  target: string;
  directory: string;
  /** The pinned list, a file in the root, as the target names it. */
  expected: string;
  delivery: string;
}

/** Who approved a click op, and when: written once its gate has the approvals its group needs. */
export interface ClickOpApproval {
  at: string;
  by: { id: string; name: string };
  /** The platform's digest as the pane drew it at Approve, a declared one's (AFK-11816) or a built-in's (AFK-12280), on a click op in afk's browser: a driver starts only while the platform still reads so. */
  platform?: string;
}

/**
 * A click op (AFK-10219, part 1 of the click ops plan): what the ops manager
 * files with `file_ask`, held in the ask's `click_op` column. The pane leads
 * with `effect`, then the account it acts as, what it reaches, its undo and
 * the hosts afk's browser goes to, each by name (the Security lead's
 * decision 23), before Approve.
 */
export interface ClickOp {
  /** What is true once it is done, worded for the person deciding. */
  effect: string;
  /** What it touches. */
  reach: string;
  /** Whether and how it can be undone, or that it can't. */
  undo: string;
  /** Where it acts: "GitHub". */
  platform: string;
  /** As whom: "acme-bot". */
  account: string;
  /** The exact hosts afk's browser may reach, the platform's sign-in hosts included. */
  hosts: string[];
  signIn: ClickOpSignIn;
  /** The credential slots afk may fill from a page (part 5), each shaped as a paste slot. */
  keeps: AskKeyPaste[];
  /** The credentials afk may type into a page (part 5). */
  uses: string[];
  /** What a device-code click op's run executes (AFK-10223): absent on any other. */
  run?: ClickOpRunScript;
  /** The Terraform delivery its run carries out (AFK-10226): absent on any other. */
  terraform?: ClickOpTerraform;
  approvers: ClickOpApprovers;
  /**
   * The one write on afk's own Settings it carries (AFK-10224), or null for
   * an act afk's browser or a run does. With one, Approve sends it from the
   * approver's browser, no driver starts, and the pane offers no Do it myself.
   */
  settings?: SettingsWrite | null;
  /** Null until its gate has the approvals it needs. */
  approved: ClickOpApproval | null;
  /**
   * The click op as the store holds it, with the ask's steps and check, as
   * a hash the server works out on each read and never stores. Approve
   * sends the one its pane drew, and the route refuses it once the click op
   * has changed since; it keys the approval gate, so a rewrite starts a
   * fresh one.
   */
  hash: string;
}

/** A click op as its column holds it (AFK-10219): everything but the hash, which each read works out. */
export type StoredClickOp = Omit<ClickOp, "hash">;

/**
 * Where a click op's driver run has got to (AFK-10220): starting, waiting
 * for the approver's sign-in, doing the act, and how it ended. `unchecked`
 * finished but its check didn't pass; `away` saw nobody sign in; `refused`
 * never started, or its pasted code didn't sign it in, for a reason a Try
 * again would meet again unless `refusalRetries` reads it as one that
 * invites one (AFK-12288); `lost` had its
 * session or pod end under it, or, for a device-code run, waited out its
 * bound for room in its cell and never started (AFK-11330). A device-code
 * run still `starting` with a `why` is waiting for its cell.
 */
export type ClickOpRunState = "starting" | "signing_in" | "doing" | "done" | "unchecked" | "away" | "stopped" | "refused" | "lost";

export const CLICK_OP_RUN_STATES = ["starting", "signing_in", "doing", "done", "unchecked", "away", "stopped", "refused", "lost"] as const satisfies readonly ClickOpRunState[];

/** The states a run is still going in: it has a driver, or is about to. */
export const CLICK_OP_LIVE_STATES: readonly ClickOpRunState[] = ["starting", "signing_in", "doing"];

/** One line a run shows (AFK-10220): the sign-in, or a press worded by afk's code, with the still afk took after it. */
export interface ClickOpPress {
  id: string;
  at: string;
  /**
   * `check`: afk refused a press on a check a person must pass and handed the
   * approver the screen (AFK-11816), the line naming the check's host;
   * `checked`: they handed it back, still signed in as the line's account.
   */
  kind: "signed_in" | "press" | "check" | "checked";
  /** The browser tool the line was worded from; null on the sign-in's line. */
  tool: string | null;
  line: string;
  /** The still, an asset on the click op; null where none was taken. */
  assetId: string | null;
  /** afk's judge's verdict on a press (AFK-10222, decision 27); null on the sign-in's line and on a press from before the judge. */
  verdict: "allowed" | "refused" | null;
  /** Why the judge, or afk's code before it, said so; null where it gave no verdict. */
  reason: string | null;
  /** The page the press was on as afk read it before it ran; null where afk read none. */
  pageUrl: string | null;
  pageTitle: string | null;
}

/**
 * One driver run of a click op (AFK-10220, decision 27): who pressed for it,
 * its session, where it got to, what afk's code read and did, and each line.
 */
export interface ClickOpRun {
  id: string;
  todoId: string;
  sessionId: string | null;
  state: ClickOpRunState;
  /** Who or what stopped it: a person's Stop, the account afk read, a press afk's judge refused (AFK-10222), or a plan that didn't match its pin (AFK-10226). */
  stopped: ClickOpStop | null;
  stoppedBy: { id: string | null; name: string } | null;
  /** Whoever pressed Approve, Open the sign-in or Try again for it: its sign-in is theirs. */
  approver: { id: string | null; name: string };
  startedAt: string;
  /** When `await_sign_in` stops waiting, while it waits. */
  signInUntil: string | null;
  /** The account afk's code read on the platform after the sign-in, or null before then or where none could be read. */
  accountFound: string | null;
  /** The driver's closing line. */
  result: string | null;
  /** Why it ended as it did, in afk's words: a refusal, a failed check, the account found. */
  why: string | null;
  /** Whether afk signed out of the platform before the driver ended; null until it tried, or where nothing was signed in. */
  signedOut: boolean | null;
  endedAt: string | null;
  presses: ClickOpPress[];
  /** A device-code run's sign-in (AFK-10223): null on a driver's run, and on a run before its code is read. */
  device: ClickOpDeviceSignIn | null;
  /** Whether afk ended the run but couldn't reach its cell to remove its pod (AFK-11329): sent again until the cell takes it. */
  stopUnsent: boolean;
  /**
   * A device-code run's script output (AFK-10227): the last of the lines the
   * script printed, at most `RUN_OUTPUT_CHARS`, redacted before it was
   * kept. Null on a driver's run, and before the script prints anything.
   */
  output: string | null;
  /** A Terraform run's steps as afk read them (AFK-10226): null on any other run, and on one before it signed in. */
  plan: ClickOpPlanReading | null;
  /** The host a check came from while the approver holds the screen to pass it (AFK-11816); null otherwise. */
  check?: string | null;
}

/** Who or what stopped a run. */
export type ClickOpStop = "you" | "account" | "press" | "plan";

/**
 * A Terraform run's steps (AFK-10226, the design's desk-run and
 * desk-stopped-plan boards), each stamped as afk read it: signed in, the
 * plan's changes as `<actions> <address>` lines, each marked where the
 * pinned list names it, the match, the apply, and a fresh plan after it.
 * Names and actions alone, as the pinned list holds them: never a value.
 */
export interface ClickOpPlanReading {
  signedIn: string | null;
  planned: { at: string; lines: { line: string; pinned: boolean }[]; missing: string[] } | null;
  matched: { at: string; match: boolean } | null;
  applying: string | null;
  applied: string | null;
  /** The fresh plan after the apply: clean where it changes nothing. */
  verified: { at: string; clean: boolean } | null;
}

/**
 * What afk keeps of a device-code run (AFK-10223, criterion 9): the user
 * code and the link it read from the run's output, until when the code
 * works, and the script's exit status once it ended. Never a token, and
 * never the script's output.
 */
export interface ClickOpDeviceSignIn {
  /** The code the person enters at the link; null on a code-back sign-in, whose page hands a code back instead (AFK-11666). */
  code: string | null;
  link: string;
  until: string | null;
  exit: number | null;
  /**
   * When the approver's pasted code went to the run, on a code-back sign-in
   * (AFK-11666): absent until then. The code itself is never kept.
   */
  codeSentAt?: string;
}
