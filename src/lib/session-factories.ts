import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import type { ToldEvent } from "./told-stamp";
import type { StaleAnswer } from "./domain/delivery-chains";
import type { RoleJob } from "./domain/jobs";
import type { TellResult } from "./live-session-face";
import type { PlatformText } from "./platform-text";
import type { Attached, Channels, SessionHooks, TodosInFlight } from "./session-channels";
import type { AskQuestions } from "./question-types";
import type { HarnessTool } from "./harness-tool";

/**
 * What the session code below the tools calls in the tools and the inbox
 * above it (AFK-5214): each of these reaches the session manager at load, so
 * nothing below may import it. `session-wire.ts` sets them, once at boot,
 * from above; `instrumentation.ts` loads it before any session starts.
 *
 * Each is declared here as a function type rather than taken as the `typeof`
 * of the function above, so this module names nothing above it even as a type
 * (AFK-5216); `session-wire.ts` assigning the functions themselves is where
 * tsc checks the two still match.
 *
 * Kept on `globalThis`, as `todo-readers.ts` keeps its readers: Next bundles
 * a module once per bundle, and one wiring at boot serves every bundle of
 * the server. One that nothing wired throws, naming the wire, so a test that
 * reaches one wires it, or sets the one it needs.
 */
export interface SessionFactories {
  /** The harness MCP server a product session's spawn makes. */
  productMcpServer: (productId: string, sessionId: string, attached?: Attached, channels?: Channels) => Promise<McpSdkServerConfigWithInstance>;
  /** The tools a client-docs exploration's docs server serves. */
  clientDocsTools: (
    clientId: string,
    sessionId?: string | null,
    hooks?: SessionHooks,
    inFlight?: TodosInFlight,
    ask?: AskQuestions,
  ) => HarnessTool[];
  /** The client's wiki tools a client session is served beside its docs tools (AFK-9816), none where it reads no wiki. */
  wikiTools: (opts: { clientId: string }) => Promise<HarnessTool[]>;
  /** A filer's answer to the Delivery lead about its own todo (AFK-1189). */
  answerStale: (sessionId: string, ref: string, answer: StaleAnswer, line: string) => Promise<string>;
  /** Why nobody can answer a stored card, or null (AFK-2912). */
  nobodyToAnswer: (productId: string, tool: string, proposal: unknown) => Promise<string | null>;
  /** Words told to a product's role, saved first (`role-words.ts`). */
  tellRole: (
    to: { productId: string; job: RoleJob },
    key: string,
    said: { message: PlatformText; event: { type: ToldEvent; payload: unknown } },
    opts: { wakeLabel: string },
  ) => Promise<TellResult>;
  /** A filed conversation's reader's two tools (AFK-14297), reaching only the conversation it was started on. */
  conversationTools: (sessionId: string) => HarnessTool[];
  /** The same job's two tools in its tidying mode (AFK-14298), reaching only the team it was started to tidy. */
  tidyingTools: (sessionId: string) => HarnessTool[];
  /** Its one tool in its filing mode (AFK-14300), reaching only the Ask and the team it was started for. */
  filingTools: (sessionId: string) => HarnessTool[];
  /** A Kiro session's `send_message` and `list_agents` (AFK-6743), on the relay its runner hands in. */
  peerTools: (peers: PeerChannel) => HarnessTool[];
}

/** How the tools reach afk's relay for the session behind them, handed in by whoever runs it. */
export interface PeerChannel {
  /** What the sender is told of its message: delivered, saved for a revive, heard by a role, or not delivered. */
  send(to: string, message: string): Promise<string>;
  /** This client's other live sessions, by the names `send` takes. */
  list(): Promise<string>;
}

const g = globalThis as unknown as { __afkSessionFactories?: Partial<SessionFactories>; __afkSessionsHeld?: boolean };

/** Set some or all of them: `session-wire.ts` sets every one, and a test the ones it reaches. */
export function wireSessionFactories(factories: Partial<SessionFactories>): void {
  g.__afkSessionFactories = { ...g.__afkSessionFactories, ...factories };
}

/** One of them, as the wire set it. */
export function sessionFactory<K extends keyof SessionFactories>(name: K): SessionFactories[K] {
  const f = g.__afkSessionFactories?.[name];
  if (!f) throw new Error(`the session factory ${name} is not wired: session-wire.ts sets it at boot`);
  return f as SessionFactories[K];
}

/**
 * Hold every session until the factories are wired (AFK-5772): a server's
 * `register` calls this first, since on a hub only the leader's takeover
 * loads `session-wire.ts`, and the door can reach a standby, or a leader
 * still taking over, at an address the slice still names. A runner's hello,
 * a spawn, a resume or an adoption there would write the session's status
 * and then fail its spec on the first factory, leaving the session in
 * `error` with nothing to bring it back. So each is refused before it writes
 * anything, and a runner says hello again until it reaches the leader. A
 * process that never holds, a test or a script, is judged by what it wires.
 */
export function holdSessionsUntilWired(): void {
  g.__afkSessionsHeld = true;
}

/** Why this process can't host a session yet, or null where it can. */
export function sessionsUnwired(): string | null {
  if (!g.__afkSessionsHeld || g.__afkSessionFactories) return null;
  return "this server hasn't wired its session factories: only the leader, once it has taken over, hosts sessions";
}

/** Throw before `doing` writes anything, where this process can't host a session yet (`sessionsUnwired`). */
export function assertSessionsWired(doing: string): void {
  const why = sessionsUnwired();
  if (why) throw new Error(`${doing} was refused: ${why}`);
}
