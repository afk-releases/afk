import type { ApproveUpstreamCard } from "./upstream/card";
import type { DeclaredToolSpec } from "./domain/declared-tools";
import type { DeliveryChainSpec, StaleAnswer } from "./domain/delivery-chains";
import type { Actor, RoleJob, SessionJob } from "./domain/jobs";
import type { DeliveryTargetSpec, TargetPlace } from "./domain/releases";
import type { CardVerdict, CardWait } from "./stored-card";
import type { VerifyKind } from "./verify-rounds";
import type { AskQuestions, OriginAnswerItem } from "./question-types";
import type { ClickOpsFacts } from "./walls";

/**
 * The hands a product surface is given on the session behind it, and who the
 * surface is for (AFK-5216): the seat, the channels and the cards they carry,
 * declared below the tools and the session code that both name them, so
 * neither reaches above itself for a type. The modules each was declared in
 * re-export it.
 */
/** What a product surface is narrowed to: a todo's id or ref, or nothing — an exploration. */
export type Attached = string;

/**
 * Who a product surface is for (AFK-1110): read once from the store, and all
 * that decides which tools it holds besides the channels it was handed. A
 * standing role's own tools need `rolesOn` to name its job as well as the
 * session to hold it, so a role switched off before a revive gets an
 * exploration's surface.
 */
export interface Seat {
  productId: string;
  /** The session this surface belongs to — recorded on any todo it files. */
  sessionId: string;
  /** The todo (id or ref) this session is on; absent for an exploration. */
  todoId?: Attached;
  /** The session row's job; null where there is no row (a probe, an outside caller). */
  job: SessionJob | null;
  /** The product's standing roles that are on. */
  rolesOn: readonly RoleJob[];
  /** The client that owns the product, read with it; absent where the seat was built without it. */
  clientId?: string;
  /**
   * The product is afk itself (`PLATFORM_SLUG`), whose sessions read across
   * clients (AFK-2873). Absent reads as not.
   */
  platform?: boolean;
  /**
   * This instance names no query_history connection for the seat's role
   * (`historySetUp`, AFK-10253), so it is not served query_history and its
   * briefing doesn't name it. Absent reads as set up.
   */
  historyOff?: boolean;
  /**
   * Which kind of Verify the seat is, where its job is `verify` and its
   * round is found (`roundOfSession`, AFK-6332): a change's, a plan's or a
   * range's, each served what its calls let through. Absent reads as none.
   */
  verifyKind?: VerifyKind;
  /**
   * The Click ops switch as the spawn read it, where it is on (AFK-10228):
   * the descriptions of ask_questions, file_ask and show_ask_working offer
   * a click op only then. Absent reads as off.
   */
  clickOps?: ClickOpsFacts;
}

/**
 * The hands a surface was given on the session behind it — each injected
 * because the session lives on the manager, which imports this module. A
 * channel that is absent serves no tool that would need it.
 */
export interface Channels {
  /** A session's answering, and a Do's finish and card beside it — see `DoSessionHooks`. */
  hooks?: SessionHooks | DoSessionHooks;
  /** How `list_todos` learns which todos are in flight — see `TodosInFlight`. */
  inFlight?: TodosInFlight;
  /** How `ask_questions` blocks on a human — see `AskQuestions`. Without it neither it nor `withdraw_questions` is served. */
  ask?: AskQuestions;
  /** How `request_command` waits on a human — see `RequestCommand`. Without it the tool is not served. */
  command?: RequestCommand;
  /** How a write to a signed document waits on the user — see `ApprovePolicy`: a role's for its own, a Do's or an exploration's for the Quality register (AFK-1743). */
  approvePolicy?: ApprovePolicy;
  /** How a declared tool's write, or a call using an "ask" argument, waits on the user — see `ApproveToolCard`. Without it neither can be. */
  approveTool?: ApproveToolCard;
  /** How a delivery target's write, a delivery the policy reserves, or a repo's remote or release branch waits on the user — see `ApproveDeliveryCard`. Without it none can be. */
  approveDelivery?: ApproveDeliveryCard;
  /** How an issue for a public tracker waits on whoever steers this session's work (AFK-2655) — see `ApproveUpstreamCard`. Without it none is filed there. */
  approveUpstream?: ApproveUpstreamCard;
}

/**
 * The hands every in-app session's surface can hold on the session itself:
 * answering as the origin of a todo it filed. Supplied by whoever built the
 * surface, and resolved through the session manager by id, because a revival
 * replaces the object under the row.
 *
 * Passed in rather than reached for, so the surfaces keep knowing nothing
 * about the manager that builds them. A Do session holds more — its finish and
 * its card (`DoSessionHooks` in `tools/rest.ts`); this is the part every
 * session has (AFK-101).
 */
export interface SessionHooks {
  /**
   * Settle questions a Do session on a todo this one filed routed to it
   * (AFK-178), returning what came of each. Any session may be an origin: a
   * Do or Chat that filed a todo (AFK-249), and since AFK-284 an architecture
   * pass, which the product surface had already been serving this.
   */
  answerQuestions?: (todo: string, items: OriginAnswerItem[]) => string | Promise<string>;
  /** The go-ahead check passing the batch it holds on to whoever would have had it, with its reading (AFK-10942). */
  passOn?: (todo: string, reading: string) => Promise<string>;
  /**
   * Answer the Delivery lead about a todo this session filed (AFK-1189): it
   * still applies, the filer changed it, or it no longer applies and the
   * filer closed it. Stored, so the answer outlives the session that asked.
   */
  answerStale?: (todo: string, answer: StaleAnswer, line: string) => Promise<string>;
  /**
   * When a finding wake's words last reached this session, or null
   * (AFK-4688): `add_todo` counts its ordinary filings from then.
   */
  rollUpSince?: () => Date | null;
}

/**
 * What a Do session holds on itself, supplied by whoever built it, beside the
 * answering every session has (`SessionHooks`): its finish, and the card.
 *
 * The finish is a Do's alone (AFK-101): since AFK-265 took `end_session` off
 * explorations and AFK-661 removed todo Chat, nothing else can reach it. The
 * card is Do's too: it is the one job whose todo sits on Activity under it, so
 * it is the one that may rest there (`rest_until`, `wait_for`) and keep it
 * there on a reopen (AFK-453). Where the card sits is worked out from who it
 * waits on (AFK-573), so the session no longer says (AFK-574): `holdsCard`
 * marks the surface as a Do's and does nothing.
 */
export interface DoSessionHooks extends SessionHooks {
  /**
   * `LiveSession.endAfterTurn`. Not a session saying it has finished — the
   * platform observes that from the rest verdict (AFK-265) — but what ends a
   * Do: closing its own todo, a rest or wait handed to the platform, and the
   * two board actions it takes on the user's word, stop and park.
   */
  finish: () => void;
  /** The person who typed into the turn now running (AFK-8017), whom a stop names as holding its todo, or null. */
  speaker: () => Actor | null;
  holdsCard: true;
}

/**
 * How `list_todos` learns which of a product's todos have a session on them.
 *
 * Injected rather than read here, because liveness lives on the session
 * manager and the manager imports this module — the arrow points one way
 * (AFK-92). It takes the product being listed rather than closing over the
 * session's own, because a list may now be somebody else's: a marker that
 * quietly reported "nothing live" for every foreign list would be exactly the
 * marker `todosInFlight` says is worse than none.
 */
export type TodosInFlight = (productId: string) => Promise<Set<string>>;

/**
 * How `request_command` reaches the human (AFK-276), by the same arrangement
 * as `ask_questions`'s `AskQuestions` and for the same reason. What this surface adds
 * before the call parks is the context a browser cannot have: the panel holds
 * a session id and nothing else, so the product the shell opens in and the
 * ref its tab and banner name are put on the call here.
 */
export type RequestCommand = (input: RequestCommandCall) => Promise<string>;

/**
 * How a write to the Ops policy reaches the user: the session parks it on its
 * permission card and hands back the verdict. Injected like `ask_questions`'s
 * hook, for the same reason: the session lives on the manager, which imports
 * the surfaces. A surface built without it (the HTTP
 * side door, a test) cannot write the policy at all.
 */
export type ApprovePolicy = (
  proposal: PolicyProposal,
) => Promise<{ approved: boolean; reason?: string; by?: Actor }>;

/** How a delivery card waits on the user, parked on the session's permission slot. A surface without it raises none. */
export type ApproveDeliveryCard = (card: DeliveryCard, wait?: CardWait) => Promise<CardVerdict>;

/** How a tool's card waits on the user, parked on the session's permission slot. A surface without it raises none. */
export type ApproveToolCard = (card: ToolCard) => Promise<CardVerdict>;

/** An issue for a public tracker's card (AFK-2655), declared beside the filing it parks. */
export type { ApproveUpstreamCard, UpstreamCard } from "./upstream/card";

/**
 * What the card adds before the call parks, which the browser cannot know:
 * the panel holds a session id and nothing else, and the POST that opens the
 * shell has to name a product. The ref is what the tab and the banner say.
 */
export interface RequestCommandCall extends RequestCommandInput {
  productId: string;
  /** The todo this session is on, for the tab and the banner — null above a todo. */
  ref: string | null;
}

/**
 * One write to the Ops policy, as the user's card shows it (AFK-437, adr/0046):
 * word for word. `current` is the
 * policy as it stands (null for a create), `proposed` what the write would
 * leave (null for a move or a delete), and `edit` the exact strings of an
 * `edit_doc`, which is what the card draws for one rather than the whole body.
 */
export interface PolicyProposal {
  action: "create" | "update" | "edit" | "move" | "delete";
  /** Which signed document it is: "Ops policy" or "Security standard" (AFK-992). */
  document: string;
  /** The product whose policy it is, by name. */
  product: string;
  current: { title: string; content: string } | null;
  proposed: { title: string; content: string } | null;
  edit?: { oldString: string; newString: string; replaceAll: boolean };
}

/** The one card deliveries raise: a target's or a chain's declaration (or several chains' at once, or several targets' places), a repo's remote, release branch or guards, or a delivery the policy reserves to the user. */
export type DeliveryCard = TargetProposal | TargetsProposal | PlacesProposal | ChainProposal | ChainsProposal | RemoteProposal | ReleaseBranchProposal | PushBranchProposal | PullRequestsProposal | RepoGuardsProposal | DeliveryApproval;

/** The one card declared tools raise. */
export type ToolCard = ToolDeclarationProposal | ToolCallApproval;

export interface RequestCommandInput {
  title: string;
  why: string;
  command: string;
  /** The repo to open the shell in; the product's workspace without one. */
  repo?: string;
  /** Where the cursor lands, counted back from the end of the command. */
  cursor?: number;
  /**
   * Off-turn (AFK-7220): the line of the accepted Ops policy that keeps the
   * act for the user's own hand, or the wall that stands. Required of every
   * session but the ops manager in a turn the user did not start.
   */
  why_yours?: string;
  /** Off-turn (AFK-7220): what the session found of routes 1 to 3 of the sourcing order. */
  tried?: string;
  /** What the person does once the command has run (AFK-6414): the card's footer keeps it on screen. */
  then?: string;
  /** The session needs what the command printed in the note (AFK-6414): Done asks once for a paste. */
  paste_back?: boolean;
}


/**
 * What the user's card shows when a session declares, changes or removes a
 * delivery target: the target as it stands and as it would be, line by line.
 */
export interface TargetProposal {
  kind: "target";
  action: "declare" | "change" | "remove";
  product: string;
  name: string;
  current: string[] | null;
  proposed: string[] | null;
  /** The declaration word for word, as it would be written. */
  spec: DeliveryTargetSpec | null;
}

/**
 * What the user's card shows when a session declares, changes or removes
 * several delivery targets at once (AFK-7228): each target as it stands and
 * as it would be, so a batch of target changes is one card and one Accept. A
 * removed target's `proposed` and `spec` are null.
 */
export interface TargetsProposal {
  kind: "targets";
  product: string;
  targets: { action: "declare" | "change" | "remove"; name: string; current: string[] | null; proposed: string[] | null; spec: DeliveryTargetSpec | null }[];
}

/** What the user's card shows when a session declares, changes or removes a delivery chain (AFK-1002): the chain as it stands and as it would be. */
export interface ChainProposal {
  kind: "chain";
  action: "declare" | "change" | "remove";
  product: string;
  name: string;
  current: string[] | null;
  proposed: string[] | null;
  spec: DeliveryChainSpec | null;
}

/**
 * What the user's card shows when a session declares, changes or removes
 * several delivery chains at once (AFK-3125): each chain as it stands and as
 * it would be, so one change across many chains is one card and one Accept. A
 * removed chain's `proposed` and `spec` are null (AFK-7334).
 */
export interface ChainsProposal {
  kind: "chains";
  product: string;
  chains: { action: "declare" | "change" | "remove"; name: string; current: string[] | null; proposed: string[] | null; spec: DeliveryChainSpec | null }[];
}

/**
 * What the user's card shows when a session sets or clears the places of
 * several delivery targets at once (AFK-5506): each target's place as it
 * stands and as it would be, so afk's targets take theirs on one Accept.
 * Nothing else in a declaration changes.
 */
export interface PlacesProposal {
  kind: "places";
  product: string;
  places: { name: string; current: string | null; proposed: string | null; place: TargetPlace | null }[];
}

/**
 * What the user's card shows when a session sets, moves or clears a repo's
 * remote (AFK-1308): `update_repo`'s remote_url, or `add_repo` cloning a url.
 * The remote is where the lander pushes main — `origin` on its own route, and
 * the GitHub repo it names on afk's App's — so it is the git of record, and a
 * session never moves it without the user's yes.
 */
export interface RemoteProposal {
  kind: "remote";
  action: "set" | "change" | "remove";
  product: string;
  repo: string;
  current: string | null;
  proposed: string | null;
  /** Where the App's opt-in follows the move (AFK-1045): the `owner/repo` it leaves, and the one it moves to, or null where it leaves the App. */
  optIn?: { from: string; to: string | null };
  /** The repo's push branch (AFK-10294), where it has one: what a landing pushes there in place of main. */
  pushBranch?: string;
  /** Set where the repo lands through pull requests (AFK-10411): a landing opens one there in place of pushing main. */
  pullRequests?: true;
}

/**
 * What the user's card shows when a session sets, moves or clears a repo's
 * release branch (AFK-1514): `update_repo`'s release_branch. Setting it moves
 * main behind a person's review on the git of record; clearing it lets
 * deliveries take commits the record's main never reviewed, so neither is a
 * session's alone.
 */
export interface ReleaseBranchProposal {
  kind: "release-branch";
  action: "set" | "change" | "remove";
  product: string;
  repo: string;
  current: string | null;
  proposed: string | null;
}

/**
 * What the user's card shows when a session sets, moves or clears a repo's
 * push branch (AFK-10294): `update_repo`'s push_branch. Setting it can write
 * a branch that means something to the client's own CI, and clearing it lets
 * afk write the record's main again, so neither is a session's alone.
 */
export interface PushBranchProposal {
  kind: "push-branch";
  action: "set" | "change" | "remove";
  product: string;
  repo: string;
  current: string | null;
  proposed: string | null;
}

/**
 * What the user's card shows when a session sets, changes or clears how a
 * repo lands through pull requests on the client's GitHub (AFK-10411):
 * `update_repo`'s pull_requests. Setting it stops the stray-write guard's
 * sole hold on main there and lets the client's rules decide each merge,
 * and clearing it has afk push main again, so neither is a session's alone
 * (the Security standard keeps it an Admin's act, AFK-10392). The values are
 * the modes as words, `modeWords`.
 */
export interface PullRequestsProposal {
  kind: "pull-requests";
  action: "set" | "change" | "remove";
  product: string;
  repo: string;
  current: string | null;
  proposed: string | null;
  /** The merge method, for the note: "rebase". */
  method?: string;
  /** When afk merges, for the note: checks, rules or auto (AFK-10417). */
  merge?: string;
}

/**
 * What the user's card shows when a session's `update_repo` loosens one or
 * more of a repo's guards (AFK-2003): `public`, `dco` or `lander` switched
 * off, `auto_push` switched on, or `toolchain` moved either way. Each is a
 * guard on landing or on the image sessions run in, so a session never drops
 * one without the user's yes; a tightening is written at once. `from` names
 * the repo that would lose the toolchain to this one.
 */
export interface RepoGuardsProposal {
  kind: "repo-guards";
  product: string;
  repo: string;
  changes: { guard: RepoGuard; current: boolean; proposed: boolean; from?: string }[];
}

/** What the user's card shows for a call using an "ask" argument: the call word for word. */
export interface ToolCallApproval {
  kind: "call";
  product: string;
  tool: string;
  step: string;
  args: ToolArgs;
  /** The arguments that made it ask. */
  asks: string[];
  /** Where it runs and what it runs, as the card says it. */
  lines: string[];
}

/** What the user's card shows when a session declares, changes or removes a tool. */
export interface ToolDeclarationProposal {
  kind: "declaration";
  action: "declare" | "change" | "remove";
  product: string;
  name: string;
  current: string[] | null;
  proposed: string[] | null;
  /** The declaration word for word, as it would be written. */
  spec: DeclaredToolSpec | null;
  /**
   * The tool's row word for word as the card was drawn, null where none
   * (AFK-2704): what an Accept is judged on beside `spec`, since `current`
   * and `proposed` also read each step's target and so move with it.
   */
  was: DeclaredToolSpec | null;
}

/** What the user's card shows for a delivery the policy reserves to them. */
export interface DeliveryApproval {
  kind: "delivery";
  product: string;
  target: string;
  version: string;
  changeSet: string;
  what: string;
  /** The open todos whose delivery wait this delivery would meet (AFK-1925), as the Inbox's *Unblocks* lists them. */
  waiting?: { ref: string; title: string }[];
  /**
   * What watches the target, where the accepted Ops policy says it serves
   * people (AFK-2879): each watch as the card names it, empty where nothing
   * does. Absent where the target serves nobody. Read as the card is made,
   * so a stored card keeps what was true then.
   */
  watched?: string[];
  /**
   * The pinned list a Terraform target holds its saved plan to (AFK-7276):
   * the file, by its path in the repo, and how many changes it pins, which
   * the plan matched. Absent where the target names none.
   */
  pinned?: { file: string; lines: number };
  /**
   * The Delivery dangers that put a production delivery on the card where no
   * `ask` reserves the target (AFK-6372), each as `productionDangers` words
   * it, which the card lists in place of saying the policy reserves it.
   * Absent where there are none.
   */
  dangers?: string[];
  /** Why a rollback is the user's where no `ask` reserves the target (AFK-6372), as `rollbackCardReasons` words them. Absent where there are none. */
  rollback?: string[];
  /** What an `ask-destructive` or `ask-data` line reserves to the user destroys (AFK-8360, AFK-9439), a line each. Absent where nothing does. */
  destructive?: string[];
  /** The restarts of a data store an `ask-data` line's staging step didn't prove (AFK-9439), as `dataStoreRestarts` words them. Absent where there are none. */
  restarts?: string[];
  /**
   * The deletes of something that holds data an `ask-data` or `ask-security` line keeps for the user (AFK-9443),
   * worded as row W7 of AFK-9415's plan: on such a line, the one reason left a Delivery's card names. Absent where there are none.
   */
  deletes?: string[];
  /** The raised CPU or memory requests an `ask-data` line's production step keeps for the user where no role judges them (AFK-9593), as `requestRaises` words them. Absent where there are none. */
  requests?: string[];
  /** What the step's `changes` patterns keep for the user on every line (AFK-9593), worded as row W7, as `keptChanges` words them. Absent where there are none. */
  kept?: string[];
}

/** A repo setting that guards how work lands or what sessions run in (AFK-2003). */
export type RepoGuard = "public" | "dco" | "lander" | "auto_push" | "toolchain";

/** A call's arguments, as the tool takes them. */
export type ToolArgs = Record<string, string | number | boolean>;
