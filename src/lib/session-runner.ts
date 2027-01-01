import type { Options, PreToolUseHookInput, Query, SDKAssistantMessageError, SDKMessage, SDKUserMessage, Settings } from "@anthropic-ai/claude-agent-sdk";
import { sessionAccountHold } from "./account-holds";
import { expectedApiKeySource, expectedUsageProvider, isCredentialUnreadable, mapModel, SCRIPTED_CLI } from "./account-token";
import { API_RETRY_BUDGET_MS, API_RETRY_DELAY_MS, API_RETRY_MAX_ATTEMPTS, API_RETRY_PROMPT, gatewayAnswer, type TurnFailure, type TurnFault, turnFault } from "./api-retry";
import { cellOfProduct } from "./capacity";
import { staleAddressSender } from "./cli-transcript";
import { clientHandedVars, sessionCredentialFiles } from "./credential-files";
import { DeltaPruner, pruneMark } from "./delta-prune";
import { NoWaitStood } from "./first-turn";
import { type Account, engineOf, isScriptedProvider, PROVIDER_LABEL, runsClaudeCode } from "./domain/clients";
import type { EffortLevel } from "./domain/effort";
import { PEER_MESSAGE_TOOL } from "./domain/peer-outcomes";
import { CELL_SIZED_EVENT, CELL_START_EVENT, NEEDS_A_CELL, REPO_INSTRUCTIONS_EVENT, type CellSized, type CellStart, isLiveStatus, type TaskLevel } from "./domain/sessions";
import type { ModelUsageBlob } from "./domain/spend";
import { isAfkToolCall } from "./guardrails/afk-tool-call";
import { byCommandSpec, COMMAND_SERVER, toolsByCommandAtSpawn } from "./tools-by-command";
import { withHarnessCalls } from "./guardrails/afk-tool-harness";
import { redactValue } from "./redaction";
import { currentRules } from "./redaction-rules";
import { acpCanUseToolFor, canUseToolFor, disallowedToolsFor, permissionOptions, refusalHooks, sessionSettings, sessionsInCells } from "./guardrails/approval";
import { killSwitchRefusal } from "./kill-switch";
import { KillSwitchRefused } from "./kill-switch-refused";
import type { LiveSessionFace, TurnRecord, UserInput } from "./live-session-face";
import { onHub } from "./hub";
import { log } from "./log";
import { startErrorWords } from "./start-error";
import { PEER_WAKE_HOOK_TIMEOUT_S, peerMessages } from "./peer-messages";
import { planHoldHooks, QUESTION_EVENTS } from "./plan-hold";
import { cliOwnSend } from "./peer-relay";
import { serve, servedTools } from "./docs-mcp";
import { profileOf } from "./job-profiles";
import { memoryDirFor, memoryOwnerOf } from "./memory";
import { rememberHandshake } from "./model-catalogue";
import { DIALS_EVENT, dialsFor, effortFor, modelScopeOf, runningDials } from "./model-dials";
import { rateLimitReadings } from "./rate-limit-readings";
import { isAmbient, scriptedVerdict, taskOf } from "./rest-verdict";
import { POD_GONE_AT_REST_EVENT, podGoneAtRestLine } from "./cells/moves";
import { diskFullAtEnd } from "./cells/disk-full";
import { diskEndLine } from "./cells/disk-words";
import { RunnerLink, spawnRunner, splitOptions } from "./runner-link";
import { cliProcessOf, stoppedBy } from "./runner-protocol";
import { outsideCall } from "./call-via";
import { outsideRequest } from "./request-note";
import { apartFromStarter } from "./apart-from-starter";
import { closeScreen, holdForControl, noteBrowserCall, openScreen, reopenScreen, showsBrowser } from "./screens";
import type { SessionAccount } from "./session-accounts";
import type { SessionAsking } from "./session-asking";
import type { SessionCards } from "./session-cards";
import { sessionFactory } from "./session-factories";
import { sessionLaunch } from "./session-launch";
import { accountForSession, PoolHeld, readSpawnWorld } from "./session-pick";
import { endPick, pendSpawn } from "./room-reading";
import { inputAtSpawn } from "./fresh-start";
import { pinnedKiroModel } from "./todo-account";
import { sessionRevives } from "./session-revives";
import { productOfRow } from "./session-rows";
import type { SessionSpec } from "./session-spec";
import { PLAYWRIGHT_MATCHER, PLUGIN_DIR, SCREEN_HOLD_TIMEOUT_S, usesSessionScreen, withAccountSettings } from "./session-specs";
import { endsOnFinish, sessionKind, isStoredCardLine, type SessionTurnEnds } from "./session-turn-ends";
import { markCredentialUnreadable } from "./store/bound/accounts";
import { credentialsForSession } from "./store/bound/credentials";
import { recordLimitReadings } from "./store/bound/limit-readings";
import { getProduct } from "./store/bound/products";
import { askNudgeRecord, deleteStreamDeltas, getSession, lastRest, lastTaskLevel, listDialsEvents, sessionPresence, setSessionCliId, setSessionSpawnAccount, todoHasEventOf } from "./store/bound/sessions";
import { backfillSessionSpend, recordTurnSpend } from "./store/bound/spend";
import { servedNames, webFetchRefusalHooks } from "./webfetch-refusal";
import { kubeRefusalHooks } from "./kube-refusal";
import { INLINE_ONLY_TOOLS } from "./playwright-inline";

/**
 * A session's process and its runner (AFK-39, AFK-659, AFK-839), moved out
 * of `session-manager.ts` by AFK-5224 (SM7 of AFK-5132's plan): starting
 * the CLI with everything its spec settles, adopting a runner that outlived
 * the last server, reading its stream, checking what the spawn asked for
 * against what came up, and waiting out an API outage. `SessionRunner` is
 * composed by each `LiveSession` as `runner`, and reaches the session's core
 * through `LiveSessionFace` and the concerns it is handed.
 */

/** Playwright's tools whose `filename` diverts the answer to disk, by their names here (see `playwright-inline.ts`). */
const INLINE_ONLY = new Set(INLINE_ONLY_TOOLS.map((t) => `mcp__playwright__${t}`));

/** Keeps the hook off every other tool call; the callback re-checks the set. */
const INLINE_ONLY_MATCHER = `^(${[...INLINE_ONLY].join("|")})$`;

/** The CLI's peer listing, whose result afk's relay adds to in a pod (AFK-961). */
const PEER_LIST_TOOL = "ListAgents";


/**
 * The slice of the SDK's `Query` that LiveSession actually drives: async
 * iteration, plus five control requests. Derived from `Query` rather than
 * hand-written, so the signatures cannot drift from the SDK — while leaving a
 * test double six members to implement instead of twenty-five.
 *
 * `close` is the widest of them and the only one that is not a request at all:
 * it takes the CLI process away. Ending the prompt stream asks a cooperating
 * CLI to exit; nothing else makes a wedged one go, and only the process going
 * makes the session leave the `ListAgents` its peers read.
 */
export type SessionQuery = AsyncIterable<SDKMessage> &
  Pick<Query, "interrupt" | "supportedModels" | "setModel" | "applyFlagSettings" | "close">;

/**
 * How a LiveSession reaches a Claude process.
 *
 * `runnerQuery` below is the production adapter. A scripted async iterable is the
 * second one, and having a second is what makes the seam real: the
 * back-pressured input queue, the permission bridge with its verbatim
 * VSCode-parity deny strings, and event persistence are all exercisable
 * without a Claude CLI on the box.
 *
 * `env` is not in the options a LiveSession hands over, and that omission is
 * load-bearing (AFK-39). Producing it means a ~3.2s `zsh -ilc` probe, which
 * only a real CLI has any use for: a scripted adapter discards it. When
 * `start()` built it, every test that swapped the adapter still paid for a
 * login shell — fourteen of them in session-manager.test.ts alone — and the
 * suite went from 2.7s to 76s and started timing out. Behind the seam, the
 * probe leaves with the CLI it belongs to, and no future test has to remember
 * anything.
 *
 * Which is why the adapter may return a promise: the environment has to be
 * asked for before the process can be spawned with it.
 *
 * `sessionId` rides alongside for the same reason `env` does not: it is only
 * ever wanted by the half of this that spawns a real process. It is afk's own
 * session id, and it reaches the CLI as `AFK_SESSION_ID` so that a script the
 * session runs can name the session whose work it is (AFK-320).
 *
 * `account` is the Claude account the session resolved to at start
 * (AFK-428), carried by the same reasoning: only the real adapter reads its
 * token. `credentials` likewise (AFK-438): the variables its job was given,
 * already checked at start.
 */
export type QueryFn = (params: {
  prompt: AsyncIterable<SDKUserMessage>;
  options: Omit<Options, "env">;
  sessionId?: string;
  account: Account;
  credentials?: Record<string, string>;
  /** The variables of `credentials` its spawn handed from its client's own rows (AFK-12674): its cell's dispatch swaps their pod copies by these. */
  clientHanded?: string[];
  /** A line for the session's transcript while its start waits: for room in its cell (AFK-639). */
  note?: (line: string) => void | Promise<void>;
  /** What its cell was asked to give it, where it places by Kubernetes (AFK-2625): recorded for its details. */
  sized?: (asked: CellSized) => void | Promise<void>;
  /** Whether a person waits on this start (AFK-4344): only then may it claim a warm pod in its cell. */
  person?: boolean;
  /** Aborted once the session ends (AFK-7395): a start still waiting in its cell ends with it. */
  ended?: AbortSignal;
  /** How its pod came up in its cell, warm or cold (AFK-4344): recorded for counting. */
  started?: (how: CellStart) => void | Promise<void>;
  /** Which repos' own instructions its launch carried (AFK-9193): recorded for reading what it was told. */
  carried?: (files: { repo: string; file: string; commit: string; chars: number; cut: boolean }[]) => void | Promise<void>;
  /** Servers its runner serves for `afk-tool` alone, never handing them its engine (AFK-7507). */
  unhanded?: string[];
  /** The read-only clone its runner makes before its CLI starts (AFK-10942). */
  readOnlyClone?: { path: string; dir: string };
}) => SessionQuery | Promise<SessionQuery>;

/**
 * The dev server's runner takes only a scripted account (AFK-2282): off a
 * hub, a session on an account that calls a model is refused before
 * anything spawns, and the refusal fails the start. On a hub every session
 * runs in a cell, and nothing reaches here.
 */
export function scriptedOnlyOffHub(query: QueryFn): QueryFn {
  return (params) => {
    if (!onHub() && !isScriptedProvider(params.account.provider)) throw new Error(NEEDS_A_CELL);
    return query(params);
  };
}

/**
 * The dev server's scripted runner (AFK-659, AFK-2282): the SDK's own
 * `query` in a runner outside the server, running afk's scripted CLI for a
 * scripted account (the e2e journeys and the rest-compaction still), so a
 * restart leaves the session running and the restarted server adopts it
 * (`runner-link.ts`). Hooks, `canUseTool` and in-process tools stay here,
 * answered over HTTP.
 */
const runnerQuery: QueryFn = scriptedOnlyOffHub(async ({ prompt, options, sessionId, account, credentials, unhanded, readOnlyClone }) => {
  if (!sessionId) throw new Error("a session runner needs the id of its session");
  const { env, settings } = await sessionLaunch(account, sessionId, credentials);
  // A scripted account's session runs afk's scripted CLI, which calls no model (AFK-1369).
  const cli = isScriptedProvider(account.provider) ? { ...options, pathToClaudeCodeExecutable: SCRIPTED_CLI } : options;
  return spawnRunner({ sessionId, prompt, options: withAccountSettings(cli, settings), env, unhanded, readOnlyClone });
});

/**
 * A hub's (AFK-639): every spawn, wake and revive runs as a Sandbox in the
 * cell that serves the session's client, admitted by that cell's budget, its
 * runner pulling from the hub through the cell's agent (`cells/sessions.ts`).
 * Nothing on a hub spawns a session locally.
 */
const cellQuery: QueryFn = async ({ prompt, options, sessionId, account, credentials, clientHanded, note, sized, person, started, carried, ended, unhanded, readOnlyClone }) => {
  if (!sessionId) throw new Error("a session in a cell needs the id of its session");
  const memoryDir = (options.settings as { autoMemoryDirectory?: string } | undefined)?.autoMemoryDirectory ?? null;
  // Loaded here, not at the top: the cells' modules reach back into the store and the coordinator.
  const { dispatchToCell } = await import("./cells/sessions");
  return dispatchToCell({
    sessionId,
    prompt,
    options,
    account,
    credentials: credentials ?? {},
    clientHanded: clientHanded ?? [],
    cwd: options.cwd ?? "",
    memoryDir: typeof memoryDir === "string" ? memoryDir : null,
    plugin: PLUGIN_DIR,
    repoRoot: process.cwd(),
    note,
    sized,
    person: person ?? false,
    started,
    carried,
    ended,
    unhanded,
    readOnlyClone,
  });
};

/**
 * Every session runs on a hub in a cell (AFK-639), and on the dev server in
 * the scripted runner: none runs in the server's own process (AFK-667).
 */
export function defaultQuery(): QueryFn {
  return sessionsInCells() ? cellQuery : runnerQuery;
}

/**
 * The credential variables a session's job is given on its product
 * (AFK-438), each checked on disk now, or read from OpenBao into the
 * session's own directory, with its own OpenBao token by path, `BAO_TOKEN_FILE`
 * (AFK-643, AFK-859), as `credentials`, and which of them were its client's own
 * rows (AFK-12674), as `clientHanded`. Throws naming
 * the credential when one cannot be had, which fails the spawn:
 * `credentialEnv` says why there is no fallback. Nothing for a session on no
 * product.
 */
async function sessionCredentialEnv(sessionId: string): Promise<HandedCredentials> {
  const handed = await credentialsForSession(sessionId);
  if (!handed) return NONE_HANDED;
  const product = await getProduct(handed.productId);
  const credentials = await sessionCredentialFiles({
    sessionId,
    productId: handed.productId,
    clientId: product?.clientId ?? "",
    productName: product?.name ?? "This product",
    job: handed.job,
    credentials: handed.credentials,
  });
  return { credentials, clientHanded: clientHandedVars(handed.credentials) };
}

/** What a spawn hands a session: its credentials' files by variable, and those of them its client's own rows gave. */
type HandedCredentials = { credentials: Record<string, string>; clientHanded: string[] };

const NONE_HANDED: HandedCredentials = { credentials: {}, clientHanded: [] };



/** What an adopted turn's judge is told in place of what began it (AFK-658). */
const ADOPTED_TURN_NOTE =
  "(afk restarted during this turn and the new server took the session over partway, so what started the turn and the tools it ran before the restart are not shown here.)";


export function emptyTurn(): TurnRecord {
  return { user: "", tools: [], text: "", endSession: false, restUntil: false, starter: null, storedCard: false, handedOver: false };
}


/**
 * An assistant message's text, its blocks joined: the CLI's "API Error: …"
 * line, where a failed request's message carries one (AFK-840).
 */
function assistantText(message: SDKMessage): string {
  const content = (message as { message?: { content?: unknown } }).message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (b && typeof b === "object" && (b as { type?: string }).type === "text" ? String((b as { text?: unknown }).text ?? "") : ""))
    .join("\n");
}


/**
 * How long after an adoption a kept Do's browser is read (AFK-10488): the
 * adopting hello already carries its pages, so this is room for them to
 * settle, not a wait on later hellos, which come up to `HELLO_MS` apart
 * (AFK-11118).
 */
export const ADOPT_SCREEN_KEEP_MS = 6_000;

/** An adopted Do's keep for its browser, armed again where Screens offers it (AFK-10488). */
export async function rearmScreenKeep(sessionId: string, todoId: string): Promise<void> {
  if (!(await showsBrowser(sessionId))) return;
  const { answerDelivery } = await import("./answer-delivery");
  answerDelivery.keepForScreens(sessionId, todoId);
}

/** What a runner reaches of its session beside the core: the concerns each `LiveSession` composes. */
export interface RunnerConcerns {
  turnEnds: SessionTurnEnds;
  cards: SessionCards;
  asking: SessionAsking;
  accounts: SessionAccount;
}

export class SessionRunner {
  private readonly turnEnds: SessionTurnEnds;
  private readonly cards: SessionCards;
  private readonly asking: SessionAsking;
  private readonly accounts: SessionAccount;

  constructor(
    private readonly session: LiveSessionFace,
    concerns: RunnerConcerns,
    specFactory: () => Promise<SessionSpec>,
    queryFn: QueryFn,
  ) {
    this.turnEnds = concerns.turnEnds;
    this.cards = concerns.cards;
    this.asking = concerns.asking;
    this.accounts = concerns.accounts;
    this.specFactory = specFactory;
    this.queryFn = queryFn;
  }

  q: SessionQuery | null = null;

  /** Aborted by an End (AFK-7395): the latest spawn's start, wherever it still waits. */
  private spawnEnded: AbortController | null = null;

  private queryFn: QueryFn;

  private specFactory: () => Promise<SessionSpec>;

  spec: SessionSpec | null = null;

  /** The pump, once it runs: settles when the stream has ended, however it ended. */
  pumped: Promise<void> | null = null;

  /**
   * What the latest spawn asked its CLI for (AFK-839), checked against that
   * spawn's first `init`: the CLI degrades rather than fails on a credential
   * or a mode it can't have, so each is asserted where it is reported.
   */
  private initGuard: { account: Account; model: string | null; checked: boolean; usageChecked: boolean } | null = null;
  /** The Kiro model this spawn runs as it is, named on its todo's pin (AFK-8575): never mapped. */
  private asChosen: string | null = null;

  /**
   * The init guard failed this spawn, or its start failed on an error result
   * (AFK-2265): its stream ending is that failure, already said.
   */
  private guardFailed = false;

  /**
   * The API error this turn died to: the `error` on the last main-thread
   * assistant message, with its text, the "API Error: …" line (AFK-840), read
   * once by the `result` that follows (`turnFault`). Null on every turn
   * that ended for any other reason, which is almost all of them, and on one
   * the CLI recovered from after a synthetic error message (AFK-483).
   */
  private turnFailure: TurnFailure | null = null;

  /**
   * Consecutive turns lost to a retryable API error. Reset by any turn that
   * ends otherwise, so a session that recovers gets the whole budget again
   * next time Claude.ai falls over.
   */
  apiRetries = 0;

  /** A retry waiting out its minute, held so anything else can cancel it. */
  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Which of this session's stream deltas have died (AFK-503, ADR 0047): fed
   * every message as it is stored, and its answer deleted there and then,
   * one message's deltas at a time. It lives as long as this object, so a
   * revived process's first `assistant` also retires a crashed one's
   * partial message, exactly as the fold does.
   */
  private readonly deltas = new DeltaPruner();

  /**
   * No earlier than this was anything this live session prunes written
   * (AFK-726): its pruner sees only what it stored, so a delete bounded by it
   * visits only the partitions of its own life. Ten minutes before its birth,
   * for the database's clock against this one.
   */
  private readonly writtenSince = new Date(Date.now() - 10 * 60_000).toISOString();

  /**
   * Whether a person waits on this process's start (AFK-4344): what started
   * it was typed by a person, not a platform wake, a route or a Do's opening
   * line. Only such a start claims a warm pod in its cell.
   */
  personWaits = false;

  /**
   * Which CLI process is answering, off the `messaging_socket_path` on its
   * `init` — `/tmp/cc-socks/<pid>.sock`, one per process and re-announced on
   * every turn.
   *
   * The ledger's whole difficulty is that a `result`'s `total_cost_usd` is
   * cumulative *for that process* and starts again at zero when a revive
   * spawns a new one, so a turn's cost is a difference only while the process
   * is the same one. This is how it says so. Held in memory only to be
   * written down on each row; the delta itself is computed from the ledger,
   * so an afk restart costs nothing.
   */
  private cliProcess: string | null = null;

  /**
   * Which CLI process is answering, for its background tasks (AFK-9520):
   * `cliProcessOf` its `init`, the socket where there is one and else the
   * runner's stamp, since Claude Code's `init` in a cell pod names no socket.
   * The ledger keeps `cliProcess`, so its live rows still match its backfill.
   */
  private taskProcess: string | null = null;


  /** Puts a start's first words on the session, for start to say before the spawn. */
  private async sayFirst(firstPrompt: UserInput): Promise<void> {
    // A wake's own event goes first, so the turn its prompt starts reads
    // what it serves (AFK-1945), as a told role's turn does.
    if (firstPrompt.wake?.event) await this.session.record(firstPrompt.wake.event.type, firstPrompt.wake.event.payload);
    // A proof's steps' start is Proof session's message, a peer's, never typed (AFK-12497).
    if (firstPrompt.proofSession) await this.session.receiveProofSessionMessage(firstPrompt.text, firstPrompt.proofSession, true);
    else await this.session.sendUserMessage(firstPrompt.text, firstPrompt.attachments, firstPrompt.speaker ?? null, !!firstPrompt.wake);
  }

  /**
   * `resumeFrom` is the CLI session id of a dead conversation: the CLI loads
   * that transcript before taking the first prompt, so the revived process
   * carries the full history. The spec (cwd included) must match the original
   * closely enough for the CLI to find it — specs are deterministic per
   * attachment, so it does.
   *
   * `firstPrompt` is optional, for a revive whose first words a route puts on
   * the input before it spawns (`revive`'s callback). The process
   * still spawns — the briefing, the tools and the skills are all loaded, so
   * the first word costs no warm-up — it simply takes an empty input queue,
   * and comes to rest on `idle` rather than reporting work it is not doing.
   */
  async start(
    firstPrompt?: UserInput,
    model?: string,
    effort?: EffortLevel | null,
    resumeFrom?: string,
  ) {
    // The page a person started this from answers once this settles (AFK-14707), however the opening ends.
    let opened: boolean;
    try {
      opened = await this.opening(firstPrompt);
    } finally {
      this.session.settleFirstSaid();
    }
    if (!opened) return;
    // The kill switch (AFK-1062): whatever path reached here, nothing spawns.
    const stopped = await killSwitchRefusal("Starting a session");
    if (stopped) {
      await this.failStart(new KillSwitchRefused(stopped));
      return;
    }
    let spec: SessionSpec;
    try {
      spec = await this.specFactory();
    } catch (e) {
      await this.failStart(e);
      return;
    }
    this.spec = spec;

    // Ended while the spec was still being built. The press reaped a process
    // that did not exist yet, so spawning one now would leave a CLI running
    // for a session every surface already reads as over.
    if (this.session.endedByHand) {
      this.session.settleStart({ up: false, ended: true });
      return;
    }

    this.session.model = model ?? null;
    // What the model will actually take, not what the chain nominated: a
    // Haiku session carries no effort even where a rung names one, and the
    // picker's row is absent to match.
    let sending = await effortFor(model, effort ?? null);
    this.session.effort = sending ?? null;

    // A subscription serves only its holder (AFK-1053): a session whose
    // work someone else owns waits rather than spawn on it, whether this is
    // a start, a wake or a revive. What it reads to judge that, the pick
    // below takes as it is (AFK-3417), rather than reading it all again.
    const spawnWorld = await readSpawnWorld(this.session.id).catch(() => undefined);
    // A Kiro model named on its todo's pin (AFK-8575): the Do starts, and
    // resumes, on that ID as the seat names it, past the dials and the map.
    // Its effort goes as asked, and Kiro sets it only where the model lists it.
    this.asChosen = spawnWorld ? pinnedKiroModel(spawnWorld.pin, spawnWorld.pools) : null;
    if (this.asChosen) {
      model = this.asChosen;
      this.session.model = model;
      sending = effort ?? undefined;
      this.session.effort = sending ?? null;
    }
    const accountHold = await sessionAccountHold(this.session.id, spawnWorld).catch(() => null);
    if (accountHold) {
      await this.accounts.waitForAccount(accountHold, true);
      return;
    }

    // The account is resolved here, at spawn, and the spawn fails when its
    // token cannot be read (AFK-428), or when a credential file its job was
    // given is missing (AFK-438). Caught rather than left to reject:
    // `start` is never awaited, so an escaped throw would leave the session
    // reading `starting` with nothing to say why.
    try {
      // The pick (AFK-2754): the pool's account for this spawn, with its
      // model and the warm rule. A wholly held pool starts nothing.
      // With room kept for the sessions running on each account (AFK-12491), and pending until the meter shows it.
      this.session.account = await accountForSession(this.session.id, { model: model ?? null, world: spawnWorld, room: {} });
      await pendSpawn(this.session.id, this.session.account.id).catch((e: unknown) => log.error("session-manager", `could not keep ${this.session.id}'s pick as pending`, e));
      // A click op's driver only where every call passes afk's hook gate (AFK-10220, decision 24).
      if (spec.clickOpDriver) {
        const refused = (await import("./click-op-plan")).engineRefusal(engineOf(this.session.account.provider));
        if (refused) throw new Error(refused);
      }
      // Before the runner exists, so a server that adopts it reads the
      // account it really runs on (AFK-1133).
      await setSessionSpawnAccount(this.session.id, this.session.account.id);
      // A conversation the picked account's engine can't load starts afresh (AFK-11535), and held messages ride first (AFK-13833).
      resumeFrom = await inputAtSpawn(this.session, resumeFrom, engineOf(this.session.account.provider));
      // How it reaches afk's tools (AFK-7507): what its first spawn recorded,
      // so a revive runs the way it started, whatever either setting says now.
      if (await toolsByCommandAtSpawn(this.session.id, this.session.account, resumeFrom !== undefined)) {
        spec = this.spec = byCommandSpec(spec);
      }
      // And the dials it runs on (AFK-1112), which the transcript draws
      // nothing for: an adopting server reads them back, with any switch
      // after, rather than resolving a chain Settings may since have moved.
      await this.session.record(DIALS_EVENT, { model: this.session.model, effort: this.session.effort });
      const credentials = await sessionCredentialEnv(this.session.id);
      // The session's browser gets its debugging port now (AFK-613), written
      // into the config its `playwright` server was told to read, so the
      // port is this process's: a revive's Chrome is a new one.
      // A screen that cannot open costs the screen, never the session.
      if (usesSessionScreen(spec, this.session.id)) {
        await openScreen(this.session.id, spec.screen).catch((e) => log.error("session-manager", `no screen for session ${this.session.id}`, e));
      }
      this.q = await this.spawn(spec, model, sending, resumeFrom, this.session.account, credentials);
      if (this.q instanceof RunnerLink) this.attach(this.q);
    } catch (e) {
      // Ended while it started, or failed: either holds no room (AFK-12491).
      endPick(this.session.id);
      // Ended while it started (AFK-7395): the End ended the start, which is no failure.
      if (this.session.endedByHand) {
        this.session.settleStart({ up: false, ended: true });
        return;
      }
      // Every account in its pool is held (AFK-2754): it waits as a held
      // account's work does, a resting Do due when the first comes back.
      if (e instanceof PoolHeld && !e.pick.passed.every((p) => p.kind === "model")) {
        await this.accounts.waitForAccount(e.message, true, e.pick.backAt);
        return;
      }
      await this.failStart(e);
      return;
    }

    // Ended while the process was spawning — the adapter's wait includes the
    // login-shell probe, seconds on a cold box, which is exactly when a
    // session pressed and then thought better of gets its End. The press found no
    // query to reap, so reap this one; going on would set `idle` over
    // `ended` and leave a CLI no End can reach (AFK-244).
    if (this.session.endedByHand) {
      this.session.settleStart({ up: false, ended: true });
      this.session.inputQueue.close();
      try {
        this.q.close();
      } catch {
        // Already gone. Nothing to reap.
      }
      return;
    }

    const held = this.session.heldBehindFirst ?? [];
    this.session.heldBehindFirst = null;
    for (const message of held) this.session.inputQueue.push(message);
    this.pumped = this.startPump();

    // Nothing was ever said to this one, so it is not working — it is waiting
    // on a human, which is what `idle` means everywhere else and what puts it
    // in the bell as something that needs you.
    //
    // Here rather than on the CLI's `init`, which is where every other status
    // this session reports comes from, because init is not a boot signal: the
    // CLI runs its SessionStart hooks, then goes quiet and does not announce
    // itself until it has a turn to run. Verified against CLI 2.1.241 — a
    // prompt-less session sat at `starting` for four minutes and reached
    // `running` the instant a message arrived. So the honest moment is this
    // one: the process is up, the briefing and the tools are loaded, and the
    // platform has done everything it is going to do unprompted.
    //
    // `spoken` rather than `firstPrompt`, because the session is in the live
    // map before this method is called: a human who typed while the spec was
    // still being built has already made this a working session, and parking
    // it on `idle` would strand a message in flight.
    if (!this.session.spoken) await this.session.setStatus("idle");
    // Up, for a session nothing was said to: it has no first turn to wait
    // for. One that was spoken to is up only at its CLI's `init` — a process
    // that spawns and dies before its first turn (a resume handle the CLI no
    // longer has) heard nothing it was carrying (AFK-548).
    if (!this.session.spoken) this.session.settleStart({ up: true });

    // Refresh the catalogue memo for free — this session paid for the same
    // init handshake anyway, so pickers stay warm while sessions are active
    // (never a Kiro seat's, `rememberHandshake`, AFK-8555).
    const account = this.session.account;
    void this.q
      .supportedModels()
      .then((models) => rememberHandshake(account, models))
      .catch(() => {});
  }

  /** `start`'s opening, up to and including its first words: false where it failed and goes no further. */
  private async opening(firstPrompt?: UserInput): Promise<boolean> {
    // Persist the state the constructor only ever held in memory. A new
    // session's row is born 'starting' so this changes nothing for it, but a
    // revived one reuses a row that still says `idle` — and without this it
    // keeps saying so, green dot and all, until the CLI's init lands a
    // process spawn and a transcript reload later.
    await this.session.setStatus("starting");
    // Whatever card the last process left open died with it (AFK-817).
    await this.session.card.retire("gone");
    // And so did its question, before the new process can ask (AFK-13834).
    await this.asking.closeDeadGrill();
    // A row an earlier process left says whatever that process last knew of
    // the user; this one starts from what it holds (AFK-741).
    this.session.presence.save();
    // A platform message sent while the spec and process are still coming
    // up waits behind the first prompt rather than overtaking it (AFK-521):
    // a sitting's second answer, given while the wake its first answer
    // started is spawning, would otherwise reach the model ahead of the
    // rules that wake carries.
    // Nothing at all, and nothing worth saying, both mean silence: a session
    // must not be spoken into by an input that turned out to carry
    // neither words nor files.
    const saying = !!firstPrompt && !!(firstPrompt.text.trim() || firstPrompt.attachments?.length);
    this.session.heldBehindFirst = saying ? [] : null;
    // A person typed what starts it, rather than the platform (AFK-4344), or
    // a driver standing for one did (AFK-7909).
    this.personWaits ||= !!(firstPrompt?.speaker || firstPrompt?.driven) && !firstPrompt.wake;
    // The prompt is said now, before the kill switch, the account pick and
    // the spawn (AFK-4343): on a hub the spawn waits for room in the cell,
    // the gateway's route and the runner's hello, minutes on a busy cell, and
    // the transcript showed nothing of who asked what until then. The input
    // queue holds it until the runner reads it, so the CLI hears it once,
    // behind what a revive put there first. The status stays `starting`:
    // only `idle` moves to `running` on words. A start that then fails or
    // waits shows its line beneath the prompt.
    if (firstPrompt && saying) {
      try {
        await this.sayFirst(firstPrompt);
      } catch (e) {
        await this.failStart(e);
        return false;
      }
    }
    return true;
  }

  /**
   * Take over a session whose runner outlived the server that started it
   * (AFK-659): a restart, a release or a crash took the last server, and the
   * runner kept the CLI's turn going. The spec is built again as a revive's
   * would be, its hooks, permissions and tools are bound to the runner's
   * calls, and the outbox is read from where the last server left it.
   *
   * What lived only in the last server's memory — a card on screen, the
   * grill, a question routed out — is not carried: the runner retries the
   * call that was waiting on it, so it is asked again, never dropped. The
   * card it was waiting on is closed in the log as replaced (AFK-703),
   * before the retry raises the new one: neither a yes nor a no, and
   * otherwise left open until the session's end, drawn again the moment
   * the new card is answered.
   *
   * Whether the user is in the turn is carried, from the row (AFK-741): the
   * retried call is put on the slot or stored by it, and Explorations and
   * the Inbox count the session by it. A question card the log still draws
   * is closed the same way the permission is, by writing the empty queue
   * the last server never got to: the retry draws it again if it is still
   * wanted, and a press on the old one would reach a card nobody holds.
   */
  async adopt(link: RunnerLink, busy: boolean, asked = false) {
    this.session.cameBack = true;
    this.session.adoptedAt = Date.now();
    // Entries the runner dropped before this board's record of them was put
    // back (AFK-711) are said in the session's own order, before what follows.
    link.onLost = async (from, to) => void (await this.session.record("runner_gap", { from, to }));
    this.attach(link);
    // First, before the runner is bound and can retry the call that reads it.
    this.session.presence.load(await sessionPresence(this.session.id));
    // An idle session comes back with the reading it was at (AFK-752), read
    // flag and all, so the Inbox, the Explorations count and the next peer
    // turn's standing state see what they saw before. Nothing it armed is
    // armed again: its push, its end-after-hold and its nudge belonged to
    // the last server, and is armed below where it still applies: the park
    // hold, the finish hold (AFK-1088) and the `waiting` ceiling (AFK-1136).
    // One adopted mid-turn is judged at that turn's end.
    if (!busy) {
      const rest = await lastRest(this.session.id);
      if (rest) this.turnEnds.atRest.restore(rest);
    }
    // The CLI it takes over is the one that announced its tasks to the last
    // server, and announces them again only when they change (AFK-1176). So
    // it comes back with that process and that set; the process too, or its
    // next turn's `init` would read as a new one and wipe the set again.
    const level = await lastTaskLevel(this.session.id);
    if (level) {
      this.cliProcess = level.socket;
      this.taskProcess = level.process;
      this.session.liveTasks = level.tasks.map(taskOf);
    }
    // The runner asks the call again (AFK-703), so the card it left is replaced.
    await this.session.card.retire("replaced");
    await this.asking.closeDeadGrill();
    await this.session.setStatus(busy ? "running" : "idle");
    this.session.spoken = busy;
    await this.adoptAskNudge(busy);
    // Left with no rest by a turn that said nothing (AFK-9176): it takes the
    // rest such a turn now ends on, before the holds below read it. A Verify
    // adopted idle with no verdict ends a grace on (AFK-11200).
    if (!busy) await this.turnEnds.settleAdoptedIdle();
    // A turn adopted partway is judged at its end on what this server saw of
    // it, which is only the part after the restart (AFK-658): with nothing
    // said, the classifier read a Do finishing its ping as "stalled, no user
    // input". So it is told, rather than handed a guess at what began it.
    if (busy) this.session.turn.user = ADOPTED_TURN_NOTE;
    let spec: SessionSpec;
    try {
      spec = await this.specFactory();
      this.spec = spec;
      // The account it was spawned on, never its client's now (AFK-1133).
      this.session.account = await this.accounts.spawnedAccount();
      this.session.cliSessionId = (await getSession(this.session.id))?.cliSessionId ?? null;
      // Its last server stored what it delivered before it could charge it
      // (AFK-726): the ack is the store, so a `result` stored and never taken
      // is charged here, once, by its seq, to the account that ran it.
      await backfillSessionSpend(this.session.id, this.session.account.id).catch((e) =>
        log.error("session-manager", `could not charge session ${this.session.id}'s stored turns`, e),
      );
      // Its browser is already up, on the port its config names.
      if (usesSessionScreen(spec, this.session.id)) await reopenScreen(this.session.id);
      // What its spawn recorded and every switch since (AFK-1112), never the
      // chain as Settings say now: that answered a process this one is not.
      // A runner spawned before spawns recorded theirs reads the chain, as
      // adoption always did.
      const dials =
        runningDials(await listDialsEvents(this.session.id)) ??
        (await dialsFor((await this.session.identity())?.job ?? null, await modelScopeOf(await getSession(this.session.id))));
      this.session.model = dials.model;
      this.session.effort = dials.effort;
      this.q = await this.spawn(
        spec,
        this.session.model ?? undefined,
        this.session.effort ?? undefined,
        undefined,
        this.session.account,
        NONE_HANDED,
        async ({ prompt, options }) => {
          // What `spawnRunner` does for a fresh one: the calls bound, the
          // session's input passed on.
          const { callbacks } = splitOptions(options);
          link.bind(callbacks);
          void link.forward(prompt);
          return link;
        },
      );
    } catch (e) {
      await this.failStart(e);
      link.close();
      return;
    }
    this.session.settleStart({ up: true });
    this.pumped = this.startPump();
    // A runner whose input had ended (AFK-2366): its session asked to finish
    // on the last server, which armed the finish grace in its own memory, so
    // the CLI still up has outlived its finish. It is taken now, as the
    // grace would have taken it.
    if (link.inputEnded) {
      this.session.finishing = true;
      this.session.inputQueue.close();
      await this.session.takeProcess("lingered", 0);
      return;
    }
    // An idle Do parked on its todo's wait (AFK-4483), on every adoption: the
    // server that served its `wait_for` marked only its own copy, so the
    // turn that parked it ended with nothing here to end it. Ended now, as
    // its turn end would have; a met wait is then the sweep's to revive. One
    // adopted mid-turn finishes that turn, whose end ends it.
    if (!busy && !asked && (await this.turnEnds.holdsTodoWait())) {
      log.info("session-manager", `session ${this.session.id} was adopted idle on a wait its todo holds, so it ends`);
      this.session.endAfterTurn();
      return;
    }
    // A Do kept running for its browser on its stored Question (AFK-10488):
    // the keep's check lived in the last server's memory, so it is armed
    // again here, from now, where Screens still offers the browser. Asked
    // a few hellos on, since a pod's pages come with its runner's hello on a
    // path of their own beside this adoption.
    if (!busy) {
      const record = await this.session.identity();
      if (record?.mode === "do" && record.altitude === "todo") {
        const id = this.session.id;
        outsideCall(() =>
          outsideRequest(() =>
            setTimeout(() => void rearmScreenKeep(id, record.attachId).catch((e) => log.warn("session-manager", `screen keep for ${id}`, e)), ADOPT_SCREEN_KEEP_MS).unref?.(),
          ),
        );
      }
    }
    // The park hold (AFK-892), for what is left of it since the Do came to
    // rest; and the finish hold (AFK-1088), the same way, so a session that
    // rested `finished` just before a restart is still ended, and one already
    // past the hold is ended now. Not where Dos had routed questions to it
    // (`asked`): who still asks is put back only after `ADOPT_SETTLE_MS`, so
    // `reclaimRoute` arms it instead, once it knows nothing holds it. And the
    // `waiting` ceiling (AFK-1136), counted from the same rest, on the tasks
    // read back above; never on a stored card's `waiting`, as `carryRest`.
    if (!busy) {
      await this.turnEnds.atRest.adopted({
        restedAt: this.session.statusSince,
        asked,
        storedCard: isStoredCardLine(this.session.restVerdict?.line),
        endsOnFinish: !asked && this.session.restVerdict?.state === "finished" && (await endsOnFinish(this.session.id)),
      });
    }
  }

  /**
   * The ask nudge (AFK-803) carried across a restart (AFK-862), worked out
   * from the log as the reading is, so an install neither drops it nor
   * sends it twice. An idle session's `statusSince` comes back with it.
   *
   * - **The nudge's own turn**, adopted midway, or the rest after it: one
   *   turn has begun since the `ask_nudged`. It is `answering`, and never
   *   armed again. So is an idle session whose every turn since came to a
   *   carried rest (AFK-998): it still stands on the rest it answered on.
   *   Whose turn that rest came from is on the row, as `lastTurnUsers`.
   * - **An idle session reading as asking you**, in a turn the user did not
   *   start, otherwise: armed for what is left of the cool-down, counted from
   *   when it came to rest, and held off the Inbox meanwhile, as if afk had
   *   never restarted. One whose cool-down ran out before the restart is
   *   nudged a whole cool-down after the adoption (`ADOPTED_VIEWERS_BACK_MS`,
   *   AFK-998), as if its last viewer had just left, however long it has rested: an earlier install left it
   *   listed without one. The overdue are spaced out (`spaceAdoptedNudge`),
   *   so an install does not start every such turn at once.
   * - **Not** a stall, a Do whose rest armed the close nudge (the better
   *   question, and not re-armed itself), or a turn the user started:
   *   the ask nudge's own exclusions, and its re-check when it fires.
   */
  private async adoptAskNudge(busy: boolean) {
    const record = await askNudgeRecord(this.session.id);
    // An idle session has been at rest since it came to rest, not since this
    // server took it over: the Inbox's cool-down and a stuck row's date count
    // from here (AFK-791).
    if (!busy && record.restedAt) this.session.statusSince = Date.parse(record.restedAt);
    await this.turnEnds.atRest.adoptedNudge({
      busy,
      turnsSinceNudge: record.turnsSinceNudge,
      carriedSinceAnswer: record.carriedSinceAnswer,
      restedAt: record.restedAt ? Date.parse(record.restedAt) : null,
      turnsSinceNoWake: record.turnsSinceNoWake ?? null,
      ceilingTold: record.ceilingTold ?? false,
      doTodo: this.session.rest?.said === "finished" && (await sessionKind(this.session.id)) === "do/todo",
    });
  }

  /**
   * A Kiro session's MCP servers (AFK-6743, the Kiro plan's decision 19):
   * its harness with `send_message` and `list_agents` beside the rest, since
   * kiro-cli has no SendMessage or ListAgents of its own. Both go through the
   * relay `SendMessage`'s hook uses.
   */
  private async acpServers(servers: SessionSpec["mcpServers"]): Promise<SessionSpec["mcpServers"]> {
    const harness = servers?.harness;
    const tools = harness ? servedTools(harness) : null;
    if (!servers || !tools) return servers;
    const from = this.spec?.name ?? "a session";
    const peers = sessionFactory("peerTools")({
      send: async (to, message) =>
        (await peerMessages.send(this.session, from, to, message)) ??
        `Not delivered. No live session of this client is named ${to}. Run list_agents for the names afk's relay reaches, and send again by one of them.`,
      list: async () => (await peerMessages.relayRosterFor(this.session, true)) ?? "afk's relay reaches no other session from this one.",
    });
    const names = new Set(peers.map((t) => t.name));
    return { ...servers, harness: await serve([...tools.filter((t) => !names.has(t.name)), ...peers], "harness") };
  }

  /**
   * Whether this session's job keeps no memory (AFK-8820): asked here, never
   * of `memoryOwner()`, which `speakerOf` also reads as a speaker's role scope.
   */
  private async keepsNoMemory(): Promise<boolean> {
    const known = await this.session.identity();
    return known ? profileOf(known).keepsNoMemory === true : false;
  }

  /** The memory folder this session's settings name (AFK-657), or null on no product or client, or a job that keeps none. */
  private async memoryDir(): Promise<string | null> {
    if (await this.keepsNoMemory()) return null;
    const owner = await memoryOwnerOf(this.session.id);
    return owner ? memoryDirFor(owner) : null;
  }

  /**
   * Its spawn's settings. A job that keeps no memory turns the CLI's auto
   * memory off too: with no folder named, the CLI would read and write its
   * own per-cwd one, lost with the pod. A spawn with no owner keeps the
   * CLI's default, as before.
   */
  private async settings(): Promise<Settings> {
    const settings = sessionSettings(await this.memoryDir());
    return (await this.keepsNoMemory()) ? { ...settings, autoMemoryEnabled: false } : settings;
  }

  async failStart(e: unknown) {
    const why = e instanceof Error ? e.message : String(e);
    // A start that failed holds no room on the account it picked (AFK-12491).
    endPick(this.session.id);
    // A credential the account itself can't read fails every start on it
    // (AFK-1983): stamped, the sweep holds its work and the Inbox says what
    // to fix, where each todo would otherwise fail once in turn.
    if (isCredentialUnreadable(e)) {
      await markCredentialUnreadable(e.accountId, why).catch((err) =>
        log.error("session-manager", `could not stamp ${e.accountId}'s credential unreadable`, err),
      );
    }
    // A start that failed where no wait stood says so (AFK-9300), so its words take no waiting line.
    await this.session.record("error", { message: why, ...(e instanceof NoWaitStood ? { noWait: true } : {}) });
    await this.session.setStatus("error");
    this.session.settleStart({ up: false, why });
    // Said in the server's log too (AFK-14330), where a run with no store to
    // read, as e2e's check output is, shows why the start failed: cut and
    // redacted, as every line that tells a start's error is (AFK-12302).
    // Last, so the words' await holds back nothing the start's end does.
    log.warn("session-manager", `session ${this.session.id} didn't start: ${await startErrorWords(why)}`);
  }

  /** The CLI process, spawned through the adapter with everything `start` settled. */
  private async spawn(
    spec: SessionSpec,
    model: string | undefined,
    sending: EffortLevel | undefined,
    resumeFrom: string | undefined,
    account: Account,
    handed: HandedCredentials,
    via: QueryFn = this.queryFn,
  ): Promise<SessionQuery> {
    // The provider's own name for the model (AFK-839), or a throw naming the
    // account and the model, which fails the start rather than leaving the
    // session idle on `model_not_found`. An adopted runner spawns nothing.
    const named = via !== this.queryFn ? model : this.asChosen && model === this.asChosen ? model : mapModel(account, model);
    const driverHooks = spec.clickOpDriver ? (await import("./click-op-driver")).clickOpDriverHooks(this.session.id) : { PreToolUse: [], PostToolUse: [] };
    this.initGuard = { account, model: named ?? null, checked: false, usageChecked: false };
    this.guardFailed = false;
    // An End that came while the spawn was being readied ends it before it asks for anything.
    const ended = (this.spawnEnded = new AbortController());
    if (this.session.endedByHand) ended.abort();
    return via({
      ended: ended.signal,
      prompt: this.session.inputQueue as AsyncIterable<SDKUserMessage>,
      sessionId: this.session.id,
      account,
      ...handed,
      note: async (line) => {
        await this.session.record("cell_waiting", { line });
      },
      // No transcript line: its details read the last one (AFK-2625).
      sized: async (asked) => {
        await this.session.record(CELL_SIZED_EVENT, asked);
      },
      person: this.personWaits,
      // No transcript line either: the store counts them (AFK-4344).
      started: async (how) => {
        await this.session.record(CELL_START_EVENT, how);
      },
      // Nor here: which repos' own instructions it was handed (AFK-9193).
      carried: async (files) => {
        await this.session.record(REPO_INSTRUCTIONS_EVENT, { files });
      },
      // Served on its runner's loopback for `afk-tool`, never handed its engine (AFK-7507).
      // And the read-only clone its runner makes before its CLI starts (AFK-10942).
      unhanded: spec.toolsByCommand ? [COMMAND_SERVER] : undefined, readOnlyClone: spec.readOnlyClone,
      options: {
        model: named,
        effort: sending,
        resume: resumeFrom,
        cwd: spec.cwd,
        // The name is what peers see and address. Deterministic from the
        // spec, so a revived session answers to the same one (session-name.ts).
        extraArgs: { name: spec.name },
        includePartialMessages: true,
        plugins: [{ type: "local", path: PLUGIN_DIR, skipMcpDiscovery: true }],
        // The allowlist is the enforcement: unlisted skills — including the
        // repo's own — are hidden from the model and rejected by the Skill
        // tool. 'project' stays on so a CLAUDE.md under the cwd still loads;
        // a Do's clone is outside it, so in a cell each repo's own
        // instructions come in the system prompt instead (AFK-9193).
        skills: spec.skills ?? [],
        // A click op's driver is handed no built-in tool and no MCP server but its own (AFK-10220).
        // afk's go-ahead check holds the built-ins its list names, `Read`, `Grep` and `Glob` (AFK-10942).
        ...(spec.onlyTools ? { tools: spec.onlyTools.filter((t) => !t.startsWith("mcp__")), strictMcpConfig: true } : {}),
        settingSources: ["user", "project"],
        settings: await this.settings(),
        // The setting alone hides the tool; this refuses a call to it too.
        disallowedTools: disallowedToolsFor(spec),
        // Full bypass (AFK-1008, AFK-1010), and what decides past it, are
        // guardrail code (AFK-1004): `guardrails/approval.ts`.
        ...permissionOptions(),
        // A Kiro session's harness also serves send_message and list_agents (AFK-6743).
        mcpServers: runsClaudeCode(account.provider) ? spec.mcpServers : await this.acpServers(spec.mcpServers),
        // Rendered once, at the conversation's first launch, and sent
        // verbatim for the rest of it — every later request and every
        // `resume`. Without it, a session revived under a newer CLI, or after
        // its briefing moved, changes its own prompt prefix mid-conversation.
        // That re-caches the whole prefix and, with extended thinking,
        // discards the reasoning already behind it.
        //
        // `snapshot: true` is the SDK's own default as of 0.3.273, and it is
        // stated here anyway. It used to be the opposite — passing an
        // `append` opted the recording off — so the default has already
        // flipped once under this call site, and what it governs is adr/0008
        // rather than a detail. A flag afk writes down cannot be reversed by
        // a release note nobody reads.
        //
        // What it costs is a briefing frozen at the moment the conversation
        // began — a session revived a week later still reads the todo body it
        // was born with, until a compaction re-renders it. Deliberate: the
        // briefing is boot context and never live state, every fact in it
        // that can move has a harness tool that answers current (`read_todo`,
        // `list_docs`), and the transcript being resumed into describes that
        // older world anyway. So a fact added to `preambles.ts` reaches new
        // conversations, not live ones (adr/0008).
        //
        // Recording is still rolling out account by account, and is absent on
        // Bedrock/Vertex/Foundry; where it is off the flag is accepted and
        // does nothing.
        systemPrompt: {
          type: "preset",
          preset: "claude_code",
          append: spec.systemPromptAppend,
          snapshot: true,
        },
        canUseTool: runsClaudeCode(account.provider)
          ? canUseToolFor({
              autoAllowToolPrefixes: spec.autoAllowToolPrefixes,
              declined: async (toolName, reason) => {
                await this.session.record("permission_declined", { toolName, reason });
              },
            })
          : acpCanUseToolFor(spec),
        // Silent, and every session kind gets it: a browser tool asked to
        // write its answer to a file answers with a path instead, which is
        // no use to a session that cannot read where it landed. Dropping the
        // argument gives it the content it was after (see INLINE_ONLY).
        hooks: {
          PreToolUse: [
            {
              matcher: INLINE_ONLY_MATCHER,
              hooks: [
                async (input) => {
                  const pre = input as PreToolUseHookInput;
                  if (!INLINE_ONLY.has(pre.tool_name)) return { continue: true };
                  const args = { ...(pre.tool_input as Record<string, unknown>) };
                  if (!("filename" in args)) return { continue: true };
                  delete args.filename;
                  return {
                    continue: true,
                    hookSpecificOutput: {
                      hookEventName: "PreToolUse",
                      updatedInput: args,
                    },
                  };
                },
              ],
            },
            // What refuses a call is guardrail code (AFK-1004): the checkout
            // guard, in `guardrails/approval.ts`.
            ...refusalHooks({ productId: () => this.session.productId(), name: spec.name }),
            // A Do's first edit waits for a question on its todo (AFK-9117).
            ...(spec.route?.asker === "do"
              ? planHoldHooks(async () => {
                  const identity = await this.session.identity();
                  return identity?.altitude !== "todo" || (await todoHasEventOf(identity.attachId, QUESTION_EVENTS));
                })
              : []),
            // A peer's message to a parked Do (AFK-472). The CLI reaches only
            // sessions in its own registry, which an ended one has left, so
            // the platform saves it for the Do's revive inside the ceiling
            // (AFK-1649) — and the deny is how the sender hears it landed
            // rather than failing.
            {
              matcher: PEER_MESSAGE_TOOL,
              hooks: [
                async (input) => {
                  const pre = input as PreToolUseHookInput;
                  const args = pre.tool_input as { to?: unknown; message?: unknown };
                  if (typeof args.to !== "string" || typeof args.message !== "string" || !args.message) {
                    return { continue: true };
                  }
                  const from = this.spec?.name ?? "a session";
                  // A reply to a message's `from`, a socket its sender's
                  // process has since closed (AFK-1644), goes to the name
                  // that wrote from it, exactly as a send by that name does.
                  const named = this.session.inPod() ? null : await staleAddressSender(args.to, pre.transcript_path);
                  const to = named ?? args.to;
                  // Or to a standing role's session that has ended (AFK-1018),
                  // which its role hears instead.
                  const said = await peerMessages.send(this.session, from, to, args.message);
                  if (said === null) {
                    // A live one on this Mac: the CLI's own send, by name,
                    // with afk's tags escaped in the message (AFK-2516).
                    const updatedInput = cliOwnSend(pre.tool_input as Record<string, unknown>, named);
                    if (!updatedInput) return { continue: true };
                    return { continue: true, hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput } };
                  }
                  return {
                    continue: true,
                    hookSpecificOutput: {
                      hookEventName: "PreToolUse",
                      permissionDecision: "deny",
                      permissionDecisionReason: said,
                    },
                  };
                },
              ],
              timeout: PEER_WAKE_HOOK_TIMEOUT_S,
            },
            // A session in a pod lists its peers through afk's relay (AFK-961):
            // the CLI's own list there holds only itself, so the hub's other
            // live sessions of its client are added beside it.
            {
              matcher: `^${PEER_LIST_TOOL}$`,
              hooks: [
                async () => {
                  const roster = await peerMessages.relayRosterFor(this.session);
                  if (!roster) return { continue: true };
                  return {
                    continue: true,
                    hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: roster },
                  };
                },
              ],
            },
            // One driver at a time (AFK-613, Decided 3): while the user has
            // control of the session's browser, its browser calls wait here,
            // however long that takes, and only Hand back lets them go
            // (Decided 9). Every call is also the session's last act on its
            // screen, which the strip says. A session with no screen of its
            // own (the presenter's) passes straight through.
            {
              matcher: PLAYWRIGHT_MATCHER,
              hooks: [
                async (input, _toolUseId, { signal }) => {
                  const pre = input as PreToolUseHookInput;
                  if (!pre.tool_name.startsWith("mcp__playwright__")) return { continue: true };
                  noteBrowserCall(this.session.id, pre.tool_name);
                  const note = await holdForControl(this.session.id, signal, async () => {
                    await this.session.record("screen_waiting", {});
                  });
                  if (!note) return { continue: true };
                  return {
                    continue: true,
                    hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: note },
                  };
                },
              ],
              timeout: SCREEN_HOLD_TIMEOUT_S,
            },
            // A click op's driver's browser runs nothing once its run has ended (AFK-10220).
            ...(spec.clickOpDriver ? driverHooks.PreToolUse : []),
            // The same hold over the session's simulator (AFK-611): its
            // `idb` and `simctl` calls go through Bash, so they wait here
            // while the user has control, as its browser calls do above. A
            // device a rest shut down is booted again before the call goes.
            // Every one is also the session's last act on its simulator,
            // and a tap is rung for whoever is watching.
            {
              matcher: "^Bash$",
              hooks: [
                async (input, _toolUseId, { signal }) => {
                  const pre = input as PreToolUseHookInput;
                  const command = (pre.tool_input as { command?: unknown } | undefined)?.command;
                  // An afk-tool call drives no simulator, whatever its heredoc says (AFK-7505).
                  if (typeof command !== "string" || isAfkToolCall(command)) return { continue: true };
                  const { isSimulatorCommand, noteSimulatorCommand, resumeSimulator, simulatorAppRefusal, simulatorUdidRefusal, takeLostLeases } =
                    await import("./simulators");
                  // Nothing opens on the Mac (Decided 5), enforced rather than asked (AFK-628).
                  // Nor does an idb call tap a device other than the one it names (AFK-627).
                  const refusal = simulatorAppRefusal(command) ?? simulatorUdidRefusal(this.session.id, command);
                  if (refusal) {
                    return {
                      continue: true,
                      hookSpecificOutput: {
                        hookEventName: "PreToolUse",
                        permissionDecision: "deny",
                        permissionDecisionReason: refusal,
                      },
                    };
                  }
                  if (!isSimulatorCommand(command)) return { continue: true };
                  // A rest shut its device down and kept it: boot it again first.
                  await resumeSimulator(this.session.id);
                  noteSimulatorCommand(this.session.id, command);
                  // A lease its Mac ended since its last call (AFK-681).
                  const gone = takeLostLeases(this.session.id);
                  const note = await holdForControl(this.session.id, signal, async () => {
                    await this.session.record("screen_waiting", {});
                  });
                  const say = [gone, note].filter(Boolean).join("\n\n");
                  if (!say) return { continue: true };
                  return {
                    continue: true,
                    hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: say },
                  };
                },
              ],
              timeout: SCREEN_HOLD_TIMEOUT_S,
            },
          ],
          // A WebFetch its cell's gateway refused (AFK-3970): the CLI drops
          // the 403's body, so the session hears here which host it was, and
          // how its seat can reach it.
          // A Do's kubectl read refused its session identity (AFK-7439): the
          // note says whether the read is its own to bind or a person's
          // command, rather than a question to the ops manager.
          // A click op's driver's presses, each recorded with its line and still (AFK-10220).
          PostToolUse: [...kubeRefusalHooks(spec.route?.asker === "do").PostToolUse, ...(spec.clickOpDriver ? driverHooks.PostToolUse : [])],
          PostToolUseFailure: [
            ...webFetchRefusalHooks(() => this.session.inPod(), servedNames(spec.mcpServers)),
            ...kubeRefusalHooks(spec.route?.asker === "do").PostToolUseFailure,
          ],
        },
      },
    });
  }

  private startPump(): Promise<void> {
    return apartFromStarter(this.session.known?.job ?? null, () => this.pump());
  }

  private async pump() {
    try {
      for await (const taken of this.q!) {
        // A runner's delivery was read for afk-tool calls as it arrived; an
        // in-process query's message is read here (AFK-7503).
        const message = this.q instanceof RunnerLink ? taken : withHarnessCalls(taken);
        // Persist everything; the client reduces the stream into a transcript.
        // The stored event is named because the ledger charges a turn against
        // the `result` row's own `seq`, which is what makes that write
        // idempotent.
        // A runner's delivery was stored as it arrived, in one statement with
        // its ack (AFK-726), and its events fanned out then; an in-process
        // query's message is stored here.
        const event =
          (this.q instanceof RunnerLink ? this.q.takenEvent : null) ?? (await this.session.record("sdk", message));
        // Before anything below can `continue` past it: a retried `result`
        // is still a `result` to the fold.
        const dead = this.deltas.see(event.seq, pruneMark("sdk", message));
        if (dead.length > 0) {
          // Housekeeping: a failure leaves rows the sweep would have taken,
          // and must never take the session down with it.
          try {
            await deleteStreamDeltas(dead, this.writtenSince);
          } catch (e) {
            log.error("session-manager", `could not prune ${this.session.id}'s stream deltas`, e);
          }
        }
        if (message.type === "system" && message.subtype === "init") {
          // Before anything takes this init as the session being up.
          if (await this.checkInit(message)) break;
          // The CLI's session id is the resume handle: with it (and the same
          // spec) a dead session can be revived. Recorded on every init so a
          // resume that lands on a new CLI id keeps the row current.
          await setSessionCliId(this.session.id, message.session_id);
          this.session.cliSessionId = message.session_id;
          // Which process said it — see `cliProcess`. Read off the message
          // rather than the SDK's type, which does not name this field.
          this.cliProcess = (message as { messaging_socket_path?: string }).messaging_socket_path ?? null;
          // An init that names no process, by socket or the runner's stamp
          // (AFK-9520), can't be placed, so it counts as a new one.
          const said = cliProcessOf(message);
          const newProcess = said === null || said !== this.taskProcess;
          this.taskProcess = said;
          // And it is the one announcement of a turn beginning. `starting` is
          // the obvious case; `idle` is the one that cost AFK-131 a session's
          // sign-off. A turn is usually started by `send`, which sets
          // `running` before the CLI answers — but not every turn is. A peer's
          // SendMessage, a ScheduleWakeup, a background task finishing: the
          // CLI wakes itself and the platform never touched the input queue,
          // so the status still says `idle` from the turn before. That lie is
          // read twice and both readers act on it. `needsYou` counts an
          // `idle` with no verdict on it — which this is, since the verdict
          // went with the last turn — so the bell rings and a phone buzzes
          // for a session that is
          // working; and `endAfterTurn` takes `idle` to mean no result is
          // coming, so a `close_todo` in such a turn closes the prompt stream
          // from inside its own tool call — which is also the channel the
          // in-process MCP servers ride on, so that call and every one after
          // it come back "interrupted before a result was received".
          // From `idle` with nothing afk sent, the CLI woke itself (AFK-132).
          const selfStarted = this.session.status === "idle" && !this.session.turn.starter;
          if (this.session.status === "starting" || this.session.status === "idle") await this.session.setStatus("running");
          if (selfStarted) this.session.markWoken(event.seq);
          // Its first turn has begun, so whatever it was carrying is being
          // heard (AFK-548). A no-op on every init after the first.
          this.session.settleStart({ up: true });
          // The task level is per-process, so a set carried across a CLI
          // restart is a set of tasks that died with the last one. But init
          // also opens every turn of the same process (AFK-1176), whose tasks
          // live on and are not re-announced: only a new process resets it.
          if (newProcess) this.session.liveTasks = [];
          this.turnEnds.markQuiet();
        } else if (message.type === "system" && message.subtype === "status") {
          await this.session.noteCliStatus(message.status ?? null, (message as { compact_result?: string }).compact_result ?? null);
        } else if (message.type === "system" && message.subtype === "compact_boundary") {
          const meta = (message as { compact_metadata?: { pre_tokens?: number; post_tokens?: number } }).compact_metadata;
          await this.session.noteCompactBoundary(meta?.pre_tokens ?? null, meta?.post_tokens ?? null);
        } else if (
          message.type === "system" &&
          message.subtype === "background_tasks_changed"
        ) {
          // REPLACE, never merge — see `liveTasks`.
          // A subagent's task names its parent (AFK-3842), which the SDK's
          // own type does not carry yet.
          this.session.liveTasks = (message.tasks as TaskLevel["tasks"]).map(taskOf);
          this.turnEnds.markQuiet();
        } else if (message.type === "assistant") {
          // A synthetic assistant message carrying `error` is the CLI saying
          // it has given up on a request: its text is the "API Error: …" line,
          // written once its own in-request retries are exhausted. It almost
          // always ends the turn, with the `result` straight behind it, which
          // is where the decision is. But not always (AFK-483): a Mac that
          // sleeps mid-response gets one, and the CLI can carry on working
          // for the best part of an hour and end the turn on an ordinary
          // success. So each main-thread assistant message overwrites the
          // kind, and the `result` reads the one the turn actually ended on.
          // A subagent's messages stream past here too, thousands of them,
          // and neither set nor clear it: a subagent's failure ends the
          // subagent, not the turn, and its chatter must not hide an outage.
          if (!message.parent_tool_use_id) {
            this.session.compactedSinceSaid = false;
            const kind = (message as { error?: SDKAssistantMessageError }).error ?? null;
            this.turnFailure = kind ? { kind, text: assistantText(message) } : null;
          }
          await this.turnEnds.recordTurn(message);
        } else if (message.type === "result") {
          // Charge the turn (AFK-315, ADR 0039) before anything below can
          // take this message over: every `result` carries a cumulative
          // `total_cost_usd`, an API-outage one included, and the ledger's
          // rule is that every one of them is accounted at the moment it
          // arrives. That is also what keeps this write and the backfill —
          // which scans every stored `result` — writing the same rows.
          await recordTurnSpend({
            sessionId: this.session.id,
            eventSeq: event.seq,
            at: event.createdAt,
            cumUsd: message.total_cost_usd,
            modelUsage: (message as { modelUsage?: ModelUsageBlob }).modelUsage ?? null,
            cliProcess: this.cliProcess,
            accountId: await this.session.accountId(),
            // A peer's message names its sender here: a Do's names the todo
            // a manager's turn served (AFK-1945).
            origin: (message as { origin?: unknown }).origin,
          });
          // A turn its runner's own interrupt ended as its pod went (AFK-9521),
          // as a Kiro turn ends on a cancelled result before the pod's end is
          // heard: no rest, so the stopped end that follows reads mid-turn
          // and the session is moved and revived. Kept as ever where the hub
          // asked the runner to close, or the session to end.
          if (stoppedBy(message) && this.stoppedMidTurn()) continue;
          // The turn's end is read once (AFK-2048): the account's stamp and
          // the retry below are two effects of one answer.
          const fault = await this.readTurnFault(message);
          await this.accounts.noteAccountAuth(fault);
          // A resume handle the CLI no longer has (AFK-1349): it answers with
          // an error result of no turns and no `init` before it, then sits
          // idle, never having heard what it was carrying. That is a start
          // that failed, as a CLI dying before its first turn is (AFK-548).
          // Nothing once `init` has said it is up. The session fails there
          // and then, and its CLI goes (AFK-2265): left `idle`, its page
          // offered a composer onto a process that would never answer.
          const failed = message as { is_error?: boolean; num_turns?: number; errors?: string[] };
          if (failed.is_error && failed.num_turns === 0 && !this.session.startSettled) {
            await this.failSpawn(failed.errors?.[0] ?? "its first turn failed before it began");
            break;
          }
          if (await this.checkUsageProvider(message)) break;
          // Claude.ai is down and nothing here needs a human: wait a minute
          // and make the request again, rather than parking on `idle` and
          // buzzing a phone about a stall only "Please continue" would clear.
          if (await this.beginApiRetry(fault)) continue;
          this.apiRetries = 0;
          // Whatever was on the question card, the turn it belonged to is
          // over — see `clearGrill`.
          await this.asking.clearGrill();
          const turn = this.session.turn;
          const scripted = scriptedVerdict(message);
          if (scripted) turn.scripted = scripted;
          this.session.turn = emptyTurn();
          // What a person said while it compacted opens the turn after the
          // compaction's own (AFK-5687), so that turn is theirs, not one it woke to.
          const carried = this.session.saidWhileCompacting;
          this.session.saidWhileCompacting = null;
          if (carried) Object.assign(this.session.turn, carried);
          await this.session.idleSendingHeld();
          await this.turnEnds.turnEnded(turn);
        } else if (message.type === "user") {
          await this.session.correctPhantomCancels(message);
        } else if (message.type === "rate_limit_event") {
          // The account's own utilisation, on every turn it changes
          // (AFK-316). `unifiedWindows` is not in the SDK's own type yet —
          // read off the message rather than trusting `SDKRateLimitInfo`,
          // the same way `cliProcess` reads `messaging_socket_path` above.
          const windows = (
            message as {
              rate_limit_info?: {
                unifiedWindows?: Record<string, { utilization?: number; resetsAt?: number }>;
              };
            }
          ).rate_limit_info?.unifiedWindows;
          const info = (message as { rate_limit_info?: { status?: string; resetsAt?: number } }).rate_limit_info;
          this.accounts.rateLimitSeen = { status: info?.status, resetsAt: info?.resetsAt, windows };
          // Both windows in one quiet statement (AFK-726), less any the cell
          // gateway reads for itself: the pod's word is never the only one (AFK-6151).
          const accountId = await this.session.accountId();
          await recordLimitReadings(rateLimitReadings(message, accountId, event.createdAt), { pod: true });
        }
      }
      // A reap we asked for has already recorded the ending; doing it again
      // would emit a second status event for a session that is already over.
      if (this.session.endedByHand) {
        this.session.settleStart({ up: false, ended: true });
        return;
      }
      if (this.session.status !== "error") await this.session.setStatus("ended");
      // A stream over before its first turn began never heard what it was
      // carrying (AFK-548). A no-op once it has.
      this.session.settleStart({ up: false, why: "its CLI exited before its first turn" });
    } catch (e) {
      // Taking a process away can surface here as a throw rather than an end
      // of stream. A CLI we killed is not a CLI that died: painting the row
      // red would make every deliberate End look like a failure.
      // Nor is one `failSpawn` took away, whose failure is already said.
      if (this.guardFailed) return;
      if (this.session.endedByHand) {
        this.session.settleStart({ up: false, ended: true });
        return;
      }
      // Nor is a CLI that throws on its way out once a session asked to
      // finish and its input has closed (AFK-804). One whose last turn was
      // stopped ends its stream on that turn's error result, which the SDK
      // raises here, and a Do closed after a Stop read as a crash.
      if (this.session.finishing && this.session.inputQueue.isClosed) {
        await this.session.setStatus("ended");
        this.session.settleStart({ up: false, why: "its CLI exited before its first turn" });
        return;
      }
      // A runner that died while it had work in hand (AFK-2837) is revived
      // once a session can start again, as a boot revives one. Read before
      // the status below forgets what it was doing, and handed over before
      // the writes, which throw while the store is out.
      // So is a CLI that ended in error with its own disk full (AFK-9717),
      // read from its runner's last report since its end is no lost runner:
      // revived where a new pod's empty /tmp frees enough, and otherwise
      // ended in words that name what holds the disk.
      const disk = this.lostToRunner() ? null : this.diskFullEnd();
      const lost = this.lostToRunner() ?? (disk?.frees ? disk.kind : null);
      if (lost) void sessionRevives.reviveDied(this.session, lost, disk?.frees ? disk : null, this.stoppedBySignal());
      // A Kiro seat whose organization locks afk's briefing, or whose cloud config afk couldn't see, ends the session on a line naming its account, which holds it (AFK-7095, AFK-10730).
      const said = disk && !disk.frees ? diskEndLine(disk.holds, disk.moved, await this.isDo()) : e instanceof Error ? e.message : String(e);
      const why = await this.accounts.noteCloudStop(said).catch(() => said);
      // Its pod went once it had asked to end, or while it was idle
      // (AFK-6664): nothing was in hand, so it ends as it would have, and
      // whatever it waits on revives it, rather than reading as an error.
      const atRest = lost ? null : this.podGoneAtRest();
      if (atRest) {
        try {
          await this.session.record(POD_GONE_AT_REST_EVENT, { line: podGoneAtRestLine(why, atRest), at: atRest });
        } finally {
          await this.session.setStatus("ended");
        }
        this.session.settleStart({ up: false, why });
        return;
      }
      try {
        // Marked `lost` (AFK-4414): what a boot reads to revive it where
        // afk restarts before this server's revive runs.
        await this.session.record("error", { message: why, ...(lost ? { lost } : {}) });
      } finally {
        // Said here even where the store refused the event, so the session
        // is no longer live in this server's memory and its revive reaches it.
        await this.session.setStatus("error");
      }
      this.session.settleStart({ up: false, why });
    } finally {
      // The stream is over however it got here, early returns included, so a
      // retry still counting down is counting down towards an input queue
      // nothing is draining. Cancelling it is also what stops a dead
      // session's timer holding a reference to it for the next four hours.
      this.cancelApiRetry();
      // Nor is there a lingering process left to take (AFK-2366).
      if (this.session.lingerTimer) clearTimeout(this.session.lingerTimer);
      this.session.lingerTimer = null;
      // And whatever the session started is over with it. Every ending lands
      // here — End pressed, the session finishing itself, a stream that
      // simply died — which is why this is the one place it is done.
      void this.session.reapProcesses();
      // Its browser went with its process, so its screen closes, and a call
      // still held on the user's control lets go (Decided 4).
      await closeScreen(this.session.id);
      // A click op's run still going when its driver ended reads lost (AFK-10220).
      if (this.spec?.clickOpDriver) void (await import("./click-op-driver")).driverEnded(this.session.id).catch((e) => log.error("session-manager", `could not end session ${this.session.id}'s click op run`, e));
      // And whatever it leased on a Mac goes back.
      void this.session.giveBackMacs();
      // A `/compact` still waiting went with the process that would have run it.
      await this.session.setCompactQueued(false);
      // And a compaction before a rest it was running (AFK-5687) leaves the conversation whole.
      await this.session.endRestCompaction("failed", null, false).catch((e) => log.error("session-manager", `could not record session ${this.session.id}'s compaction ending with its process`, e));
      // And so did any card it was waiting on (AFK-817).
      await this.session.card.retire("gone").catch((e) => log.error("session-manager", `could not retire session ${this.session.id}'s open card`, e));
      // And its question, which no browser should draw again (AFK-13834).
      await this.asking.endWithProcess().catch((e) => log.error("session-manager", `could not clear session ${this.session.id}'s question`, e));
    }
  }

  /** Have a runner's link store its deliveries through this session (AFK-726). */
  private attach(link: RunnerLink) {
    link.onDeliver = (entries, hash) => this.session.storeDelivery(entries, hash);
    // An afk-tool call inside a shell command is a row of its own, and counts in the turn as its tool (AFK-8206).
    link.onShellCall = async (message) => {
      const clean = redactValue(message, await currentRules()).value;
      await this.session.record("sdk", clean);
      if (clean.type === "assistant") await this.turnEnds.recordTurn(clean as unknown as SDKMessage & { type: "assistant" });
    };
  }

  /**
   * What a runner's death took from this session (AFK-2837): its turn, or
   * the background task an idle session was waiting on. Null where the
   * runner did not die (`RunnerLink.died` is set only by its watcher), or
   * where it had nothing in hand: an End, a rest, a take or a replace each
   * set the session's state before the runner goes, and never reach here.
   */
  /** Its runner's link, where it runs in one: what its cell's word of a move loses (AFK-2624). */
  runnerLink(): RunnerLink | null {
    return this.q instanceof RunnerLink ? this.q : null;
  }

  /**
   * Where its runner went because its pod went (AFK-6664) while nothing was
   * in hand: `ending` once it had asked to end, as a Do does on `wait_for`
   * or `rest_until`, or `idle` at rest. Null otherwise, and where a person
   * ended it.
   */
  private podGoneAtRest(): "ending" | "idle" | null {
    if (!(this.q instanceof RunnerLink) || !this.q.died || !this.q.podGone) return null;
    if (this.session.endedByHand) return null;
    if (this.session.finishing || this.session.leaving) return "ending";
    return this.session.status === "idle" ? "idle" : null;
  }

  /** Its runner went because its pod went (AFK-12911): a revive waits for its cell's word of the move. */
  private stoppedBySignal(): boolean {
    return this.q instanceof RunnerLink && this.q.podGone;
  }

  /** Whether a result its runner marked stopped (AFK-9521) leaves the turn in hand: its pod went, and nothing here was ending it. */
  private stoppedMidTurn(): boolean {
    if (!(this.q instanceof RunnerLink) || this.q.closeAsked) return false;
    return !this.session.endedByHand && !this.session.finishing && !this.session.leaving;
  }

  /**
   * Whether its CLI's stream ended with its own disk full and work in hand
   * (AFK-9717), from its runner's last report (`diskFullAtEnd`).
   */
  private diskFullEnd(): { kind: "mid_turn" | "waiting_on_task"; frees: boolean; holds: string | null; moved: boolean } | null {
    const kind = this.inHand();
    if (!kind || !(this.q instanceof RunnerLink)) return null;
    const disk = diskFullAtEnd(this.session.id, Date.now());
    return disk ? { kind, ...disk } : null;
  }

  /** Whether this session is a Do, whose full disk's end line names Start (AFK-9898). */
  private async isDo(): Promise<boolean> {
    const known = await this.session.identity().catch(() => null);
    return known?.altitude === "todo" && known.mode === "do";
  }

  private lostToRunner(): "mid_turn" | "waiting_on_task" | null {
    if (!(this.q instanceof RunnerLink) || !this.q.died) return null;
    return this.inHand();
  }

  /** What it had in hand as its stream ended: a turn, a wait on a task, or nothing, which no revive follows. */
  private inHand(): "mid_turn" | "waiting_on_task" | null {
    if (this.session.endedByHand || this.session.finishing || this.session.leaving) return null;
    if (this.session.status === "idle") {
      return this.session.rest?.state === "waiting" && this.session.liveTasks.some((t) => !isAmbient(t)) ? "waiting_on_task" : null;
    }
    return isLiveStatus(this.session.status) ? "mid_turn" : null;
  }

  /**
   * Wait out an API outage rather than handing the session back to you —
   * true when this result was taken over, false to let `pump` treat it as the
   * ordinary end of a turn.
   *
   * The reasoning for the schedule, and for which failures qualify, is in
   * `api-retry.ts`. What lives here is when the platform declines to try:
   *
   * - **A session that asked to finish.** `finishing` means the queue closes
   *   on this result, and the ask arrived from a tool call in the turn that
   *   just died — its todo is already closed. Keeping it alive for four hours
   *   to recover a sign-off nobody is waiting for would leave the todo
   *   reading as in flight for the whole outage.
   * - **A session a human ended.** The process is being reaped; a nudge would
   *   land on a queue that is already closing.
   * - **A budget that has run out**, which falls through to `idle` and the
   *   buzz — the behaviour this whole method exists to postpone, arriving
   *   four hours late instead of immediately.
   */
  private async beginApiRetry(fault: TurnFault): Promise<boolean> {
    // `turnFault` decided whether this is worth retrying, beside the stamp.
    const failed = fault.kind;
    if (!fault.retry) return false;
    if (this.session.finishing || this.session.endedByHand) return false;

    if (++this.apiRetries > API_RETRY_MAX_ATTEMPTS) {
      const hours = Math.round(API_RETRY_BUDGET_MS / 3_600_000);
      await this.session.record("error", {
        message:
          `Claude.ai has been failing for ${hours}h (${API_RETRY_MAX_ATTEMPTS} attempts). ` +
          `Retrying stopped — send a message to pick it up.`,
      });
      return false;
    }

    // The HTTP status where there was a response at all (`failureStatus`);
    // a connection error that never got one leaves it null, and the error
    // kind carries what is known instead.
    await this.session.record("retry_scheduled", {
      kind: failed,
      status: fault.status,
      attempt: this.apiRetries,
      maxAttempts: API_RETRY_MAX_ATTEMPTS,
      delayMs: API_RETRY_DELAY_MS,
    });
    await this.session.setStatus("retrying");

    // Nothing should be able to get two results into a retrying session — the
    // CLI has had no prompt to answer — but overwriting the handle without
    // clearing it would leak the old timer, and a leaked one fires a nudge
    // into a session that has moved on.
    this.cancelApiRetry();
    this.retryTimer = setTimeout(async () => {
      this.retryTimer = null;
      // Anything that moved the session on in the meantime wins: a human who
      // typed, an End, a stream that died. All three cancel the timer, so
      // this is the belt to that braces.
      if (this.session.status !== "retrying" || this.session.inputQueue.isClosed) return;
      await this.session.setStatus("running");
      // Straight onto the queue, never through `sendUserMessage`: that writes
      // a `user_input` event, and `user_input` means the human spoke. Four
      // hours of outage would otherwise leave 240 bubbles in the transcript
      // saying you typed something you never typed.
      this.session.inputQueue.push({
        type: "user",
        message: { role: "user", content: [{ type: "text", text: API_RETRY_PROMPT }] },
        parent_tool_use_id: null,
      } as SDKUserMessage);
    }, API_RETRY_DELAY_MS);
    // A minute of waiting is never a reason to keep the process alive.
    this.retryTimer.unref?.();
    return true;
  }

  /** End the latest spawn's start where it still waits (AFK-7395): for room, for its pod, or for its runner's hello. */
  endStart() {
    this.spawnEnded?.abort();
  }

  /** Drop a pending retry: a human is taking over, or the session is over. */
  cancelApiRetry() {
    if (!this.retryTimer) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  /**
   * A spawn's first `init` checked against what it asked for (AFK-839). The
   * CLI degrades silently on both: an API-key account whose helper didn't
   * take reports another `apiKeySource` and runs on whatever claude.ai login
   * the machine holds, and a session that isn't in the full bypass it asked
   * for (AFK-1008), which any model runs in, would decline every gated call.
   * Either fails the session, naming the account, and takes its CLI away
   * before the turn makes a call. True when it failed, so the caller stops
   * reading.
   */
  private async checkInit(message: SDKMessage): Promise<boolean> {
    const guard = this.initGuard;
    if (!guard || guard.checked) return false;
    guard.checked = true;
    const init = message as { apiKeySource?: string; permissionMode?: string; model?: string };
    if (init.model) this.session.runningModel = init.model;
    const { account } = guard;
    const wanted = expectedApiKeySource(account.provider);
    let why: string | null = null;
    if (wanted && init.apiKeySource !== wanted) {
      why =
        `${account.name}'s session didn't sign in with its API key (the CLI reported ` +
        `apiKeySource ${init.apiKeySource ?? "none"}, not ${wanted}), so it was stopped ` +
        `rather than run on another login. Check the account in Settings › Model accounts.`;
    } else if (init.permissionMode && init.permissionMode !== permissionOptions().permissionMode) {
      // Every session runs in full bypass on any model (AFK-1008, AFK-1010).
      why =
        `${account.name}'s session started in ${init.permissionMode}, not the full bypass every ` +
        `session runs in, so it was stopped rather than ask you about every call.`;
    }
    if (!why) return false;
    await this.failSpawn(why);
    return true;
  }

  /**
   * Fail this spawn, saying why, and take its CLI away: the session reads
   * `error`, and its stream ending is this failure, already said.
   */
  private async failSpawn(why: string): Promise<void> {
    this.guardFailed = true;
    await this.session.record("error", { message: why });
    await this.session.setStatus("error");
    this.session.settleStart({ up: false, why });
    this.session.inputQueue.close();
    this.q?.close();
  }

  /**
   * A spawn's first turn checked for where it ran (AFK-841): each
   * `modelUsage` entry names its provider, and one that isn't the account's
   * means the CLI fell back to another credential, the machine's claude.ai
   * login most likely, which `apiKeySource` can't show on a cloud provider
   * (it reads `none` there either way). The session fails, naming the
   * account, before its next turn. True when it failed.
   */
  private async checkUsageProvider(result: SDKMessage): Promise<boolean> {
    const guard = this.initGuard;
    if (!guard || guard.usageChecked) return false;
    const usage = (result as { modelUsage?: Record<string, { provider?: string }> }).modelUsage ?? {};
    const ran = [...new Set(Object.values(usage).map((u) => u.provider).filter((p): p is string => !!p))];
    // A turn that reached no model says nothing: the next one is checked.
    if (ran.length === 0) return false;
    guard.usageChecked = true;
    const { account } = guard;
    const wanted = expectedUsageProvider(account.provider);
    if (!wanted || ran.every((p) => p === wanted)) return false;
    const why =
      `${account.name}'s session ran on ${ran.join(", ")} rather than ${PROVIDER_LABEL[account.provider]} ` +
      `(${wanted}), so it was stopped rather than run on another credential. Check the account in ` +
      `Settings › Model accounts.`;
    await this.failSpawn(why);
    return true;
  }

  /**
   * Read the turn that just ended, once (AFK-2048), taking its failure: what
   * it stamps on the account, whether it is retried and what the session
   * says, all from `turnFault`. The cell is looked up only for a gateway's
   * own answer, the one line that names it (AFK-1888).
   */
  private async readTurnFault(result: SDKMessage): Promise<TurnFault> {
    const failure = this.turnFailure;
    this.turnFailure = null;
    const account = this.session.account;
    const cell = failure && gatewayAnswer(failure.text) ? await this.cellName() : null;
    const { is_error, errors, num_turns, api_error_status } = result as { is_error?: boolean; errors?: unknown; num_turns?: number; api_error_status?: unknown };
    const lines = Array.isArray(errors) ? errors.filter((e): e is string => typeof e === "string") : undefined;
    return turnFault(failure, { isError: !!is_error, errors: lines, account, cell, turns: num_turns, status: api_error_status });
  }

  /** The name of the cell this session runs in, where it has one. */
  private async cellName(): Promise<string | null> {
    try {
      const row = await getSession(this.session.id);
      const productId = row ? await productOfRow(row) : null;
      return productId ? ((await cellOfProduct(productId))?.name ?? null) : null;
    } catch {
      return null;
    }
  }

}
