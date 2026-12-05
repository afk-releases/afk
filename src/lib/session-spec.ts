/**
 * What a session is launched with (AFK-5218, moved out of `session-manager.ts`):
 * the spec every job's builder returns, and the seam its builders and hooks
 * reach the session manager through.
 */
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import type { AcrossTarget, RouteReach, RouteSeat } from "./route-policy";
import type { AskQuestionsInput, AskQuestionSpec, StoreCheck } from "./question-types";
import type { RoleJob } from "./domain/jobs";
import type { QuestionImages } from "./asset-ingest";
import type { Forwarded } from "./grill";
import type { RequestCommandCall } from "./session-channels";
import type { CardVerdict } from "./stored-card";
import type { LiveSessionFace } from "./live-session-face";
import type { PlatformText } from "./platform-text";

/**
 * Everything kind-specific about a session: where it runs, which MCP surface
 * it gets, what its system prompt adds, and which MCP tools skip the
 * permission bridge. Built lazily so context reads (issue body, docs
 * snapshot) happen at start time.
 */
export interface SessionSpec {
  cwd: string;
  /**
   * What this session is called to its peers — the identity `ListAgents`
   * reports and `SendMessage` addresses. Set here rather than left to the
   * CLI, which would name it after its working directory and leave every
   * session outside a ready workspace answering to `afk-xx` (session-name.ts).
   */
  name: string;
  mcpServers: Options["mcpServers"];
  /**
   * Tools this session is spawned without, beside the integration tier's
   * own. Only a scheduled pass has any (`scheduledPassGuarded`, AFK-747).
   */
  disallowedTools?: readonly string[];
  /**
   * The only tools it may call, by afk's name, a name ending `__` standing
   * for every tool of that server (AFK-10220): a click op's driver. Claude
   * Code is handed no built-in tool and only its own MCP servers, and a Kiro
   * session's permission answer refuses anything else. Absent: every tool
   * not disallowed.
   */
  onlyTools?: readonly string[];
  /**
   * A clone of afk's remote its runner makes, then makes read-only, before
   * its CLI starts (AFK-10942): afk's go-ahead check reads code there and
   * can change none of it. `path` is the repo's on the server the runner
   * reaches, `/git/<slug>/<repo>.git`, and `dir` where it goes.
   */
  readOnlyClone?: { path: string; dir: string };
  /**
   * A click op's driver (AFK-10220): it starts only on an engine whose every
   * call passes afk's hook gate, and afk's server records each of its
   * presses and refuses its browser once its run has ended.
   */
  clickOpDriver?: true;
  /** Its browser's config beside the port afk gives it (`openScreen`'s base): a click op's driver's width and allowed origins (AFK-10220). */
  screen?: import("./screens").ScreenBase;
  autoAllowToolPrefixes: string[];
  /**
   * The session reaches afk's tools as a shell command (AFK-7507): its
   * runner serves `harness` on its loopback for `afk-tool` and never hands
   * it the engine, and its briefing ends with the note on the command
   * (`tools-by-command.ts`). Absent, it is handed every server, as before.
   */
  toolsByCommand?: boolean;
  /**
   * The whole briefing this session is started with. Every word of it is
   * built in `preambles.ts` — the doctrine has its own address, so tuning
   * what an altitude is told is not an edit to this file.
   */
  systemPromptAppend: string;
  /**
   * Platform skills this session may use, as canonical `afk:<name>` names.
   * Passing the option at all is what shuts repo-local skills out — see
   * `JOB_PROFILE` (job-profiles.ts).
   */
  skills?: string[];
  /**
   * Where this session's questions may go (AFK-1105), read once when the
   * spec is built: who asks, the roles on its product, and whether its todo
   * has a filer. `route-policy.ts` decides every hop from it, so a role
   * switched on mid-session reaches the next revival, not this turn. Absent,
   * nothing routes but a batch naming another product's role.
   */
  route?: RouteSeat;
  /**
   * The transports the route's hops run on (AFK-1105), each answering with
   * one `Reach` — reached, nobody to take it, or on but unreachable — and
   * never deciding where a batch goes: that is the seat's and the policy's.
   * Built by `routeHooks`, which the tests wire too.
   */
  reach?: RouteReach;
  /**
   * Whether no question has been put on this Do's todo yet (AFK-10942), read
   * before a batch records its own: the batch that lifts the plan hold, which
   * the go-ahead check takes. Wired only beside `reach.goAhead`; a read that
   * fails reads as not, and the batch routes as it always has.
   */
  liftsPlanHold?: () => Promise<boolean>;
  /**
   * Hand off a batch of drafted loose ends (AFK-1162) and say who sees them
   * next: the session that drew this todo, by its label, or null where they
   * went straight to the user's Inbox. Only a Do's, and only off a product
   * with the product manager on, whose own route already settles a loose end
   * without holding the Do; the field's absence refuses a draft.
   */
  handOffDrafts?: (questions: AskQuestionSpec[]) => Promise<string | null>;
  /** The product has its ops manager on (AFK-566): a hand-over's card says so where it has not. */
  opsManagerOn?: boolean;
  /**
   * Hold a batch for a role that couldn't be reached (AFK-555): the role
   * hop came back unreachable, or the role it reached died before it rested.
   * Each question is written for that role, and the role's answer revives
   * the Do. `on` is the product whose role it is, where a route reached
   * one (AFK-3605). `origin` where that role is the todo's filer, reached
   * as its origin rather than by the hop (AFK-4718). Returns what the role
   * is called; null where nothing could be written, and the card parks as
   * it did before. A Do's, on a product with a role on.
   */
  holdForRole?: (questions: AskQuestionSpec[], job: RoleJob, images: QuestionImages, on?: string, origin?: boolean) => Promise<HeldRole | null>;
  /**
   * The role on another product a batch names (AFK-595), or null where it
   * names none, or names this session's own product. Throws, with the
   * refusal the session reads, where the batch names two products, its head
   * carries no `kind`, or no role there takes it. Present on every session
   * built on the product spec.
   */
  resolveAcross?: (questions: AskQuestionSpec[]) => Promise<AcrossTarget | null>;
  /**
   * Hold a batch for the session it has sat with past `ROUTE_PARK_MS`
   * (AFK-589) — the todo's origin, or a role the route reached — so the Do
   * can park and give its slot back while that session still answers it.
   * Each question is written delivered to it, `origin` where the route
   * reached it as the todo's filer rather than by the hop (AFK-4718).
   * Returns what it is called, as
   * the note names it; null where nothing could be written, and the call
   * stays out with it. Present on every Do, and on every session on a
   * product (AFK-7627), where `holdsOnlyByCommand` says so.
   */
  holdWith?: (questions: AskQuestionSpec[], holderId: string, images: QuestionImages, origin?: boolean) => Promise<string | null>;
  /**
   * Which of these questions are still held unsettled in the store
   * (AFK-10633): the open rows held for a role or a holder, the Do's
   * todo's, or the session's own where it asks on no todo. A re-ask of
   * one a holder has since settled routes afresh rather than hearing it is
   * held. Present wherever `routeHooks` built the route.
   */
  stillHeld?: (questions: string[]) => Promise<Set<string>>;
  /**
   * Who holds this question open in the store (AFK-13163), and the other
   * open questions held with it, where this life never held it: a Do moved
   * to another pod asks again what its last life had held, and hears it is
   * still held rather than holding a second copy. Null where nothing holds
   * it. Present wherever `routeHooks` built the route.
   */
  heldBy?: (question: string) => Promise<{ who: HeldRole; questions: string[]; stale: boolean } | null>;
  /**
   * `holdWith` holds only a batch a call through `afk-tool` asked
   * (AFK-7627): an exploration, a pass or a role, which never parks, waits
   * on its route as it always has from the engine's own MCP client, and is
   * held for its holder at once only where a shell call can't wait.
   */
  holdsOnlyByCommand?: boolean;
  /**
   * The floor under a hold (AFK-555), as `parkOnSitting` is under a
   * deferral: a Do whose turn ends with questions held for a role, or for
   * its origin (AFK-589), and no wait of its own is parked on them. True
   * where it was, and the session ends.
   */
  parkOnHeld?: () => Promise<boolean>;
  /** Whether this session's product holds a sitting (AFK-528). */
  holdsSitting?: boolean;
  /**
   * Store questions that would card a user who is not in this turn
   * (AFK-528; on every product since AFK-588): each is written as a
   * deferred question, with who sent it on and why — a stored card in the
   * Inbox, whoever asks (AFK-1905 retired AFK-687's staging of a pass's and
   * a design role's on the deck). Returns their texts. Null where the user
   * is in this turn, so a card interrupts nothing, and the card holds the
   * session as it always has. Present on a Do, an exploration, a pass and
   * every role.
   */
  storeQuestions?: (questions: AskQuestionSpec[], forwarded: Forwarded[], images: QuestionImages) => Promise<string[] | null>;
  /**
   * What the asker is handed before `storeQuestions` stores a batch as a
   * card in the Inbox (AFK-1574): its product's open asks, the questions
   * already waiting there and the todos the batch names. Null where nothing
   * would be stored — the user is in this turn — so the card holds the
   * session as it always has. Present wherever `storeQuestions` is.
   */
  checkStore?: (questions: AskQuestionSpec[]) => Promise<StoreCheck | null>;
  /**
   * Store a `request_command` call that would card a user who is not in
   * this turn (AFK-890), as `storeQuestions` stores a question: a stored card
   * in the Inbox, never a slide. Returns its id. Null where the user is in
   * this turn, and the card holds the session as it always has. Present
   * wherever `storeQuestions` is.
   */
  deferCommand?: (input: RequestCommandCall) => Promise<string | null>;
  /**
   * Store a delivery's, a delivery target's or a production action's card
   * that would hold a user who is not in this turn
   * (AFK-891), as `deferCommand` stores a command. Returns its id; null where
   * the user is in this turn, and the card holds the session as it always
   * has. Present wherever `deferCommand` is.
   */
  deferCard?: (tool: string, proposal: Record<string, unknown>) => Promise<StoredCardId | null>;
  /**
   * The answer a stored card left for this exact proposal (AFK-891), spent
   * as it is read: an Accept is good for one call. Null where none waits.
   * Throws where an Accept waits that this call no longer matches.
   */
  takeCard?: (tool: string, proposal: Record<string, unknown>) => Promise<CardVerdict | null>;
  /**
   * The floor under a deferral (AFK-528): a Do whose turn ends with stored
   * cards out (AFK-588) and no wait of its own is parked on them. True where it was, and the session
   * ends.
   */
  parkOnSitting?: () => Promise<boolean>;
  /**
   * Why this session may not put a card to the user, or null where it may
   * (AFK-528): the unattended product manager on a product that holds a
   * sitting, which speaks through the deck instead. Present only on a
   * product role.
   */
  cardRefusal?: (input: AskQuestionsInput) => Promise<string | null>;
}

/**
 * Whom a Do's batch is held for (AFK-555): what the role calls itself, the
 * other product it is on, by name, where it is not the Do's own (AFK-3605),
 * and its pool's hold where every account in that pool is held, `backAt`
 * being when the first of them frees.
 */
export type HeldRole = { role: string; product?: string; pool?: { backAt: string | null } };

/** A stored card's id, and what the storing call says where nobody holds its approver group (AFK-2912). */
export interface StoredCardId {
  id: string;
  nobody: string | null;
  /** A role's Delivery item, whose call afk's tick makes on an Accept (AFK-12333): its note says so. */
  afkCalls?: boolean;
}

/**
 * What the launch specs and their hooks call on the session manager
 * (AFK-5218): handed in by the manager as it loads, with `setLaunchManager`,
 * so nothing here imports `session-manager.ts`. Each later part of
 * AFK-5132's plan that moves one of these methods out of the manager calls
 * it by a plain import instead, and takes it off this interface. What is
 * left calls `filer-reach.ts`, `session-revives.ts` and `session-tells.ts`,
 * each of which reaches this module back, so it stays a seam (AFK-5226).
 */
export interface LaunchManager {
  handOffDrafts(doSessionId: string, todoId: string, questions: AskQuestionSpec[]): Promise<string | null>;
  /** Whether a revive is bringing this session back (`round-lost.ts`, AFK-5214). */
  reviving(sessionId: string): boolean;
  /** Tell an asker the platform's message (`plan-verify.ts`'s verdicts, AFK-5214). */
  tellAsker(
    asker: { todoId: string | null; sessionId: string },
    message: (ref: string) => PlatformText,
    event: { type: string; payload: unknown },
  ): Promise<"gone" | "told" | "saved" | LiveSessionFace>;
}

// On `globalThis`, as `session-factories.ts` keeps its factories (AFK-5974):
// Next bundles a module once per bundle, so a route that loads this module
// without the manager still finds what the manager set in another bundle.
// The first copy of the manager to load wires it, and a later one leaves it.
const g = globalThis as unknown as { __afkLaunchManager?: LaunchManager };

/** The manager hands itself in as it loads (AFK-5218). */
export function setLaunchManager(manager: LaunchManager): void {
  g.__afkLaunchManager ??= manager;
}

/** The session manager, as the launch specs and their hooks call it. */
export function launchManager(): LaunchManager {
  const handed = g.__afkLaunchManager;
  if (!handed) throw new Error("LaunchManager is not wired, so no launch spec or hook can reach it: session-manager.ts sets it with setLaunchManager as it loads, and the boot loads it at takeover");
  return handed;
}
