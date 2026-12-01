/**
 * Mending a session's MCP servers that failed (AFK-7271).
 *
 * Claude Code connects each MCP server once, as its process starts, and never
 * tries a server again that failed then: every later turn's `init` reports it
 * `failed`, and the session has none of its tools for the life of the
 * process. A runner keeps one CLI for its session's life, so on 15 Nov 2026
 * every session that started while the cell agent's queue held its
 * `initialize` past the CLI's 30 s connect limit (AFK-7287) kept no harness
 * tools, wake after wake, even once the hub answered again.
 *
 * So the runner asks the CLI which servers stand where before each turn the
 * hub sends it, and at each turn's end, for a turn the CLI starts itself, and
 * reconnects every one it serves that has failed. A message from the hub is
 * the hub answering, so a reconnect then finds it. Only the servers the runner
 * relays are mended: one the session's options name directly is not afk's to
 * retry. One mend runs at a time, and each is bounded: the message goes to the
 * CLI after {@link MEND_MS} whatever came of it, so a hub still slow costs a
 * turn its tools and never holds the message, and the next message tries
 * again. Each attempt is recorded ({@link MCP_MEND_SUBTYPE}), with the
 * server's status before and after, so a session's recovery can be read from
 * its events. A Kiro session offers the same two calls, read from Kiro's own
 * MCP status and reset (AFK-10257, `kiro-engine.ts`); an engine with neither
 * is never asked.
 *
 * Only erasable TypeScript here: the runner runs this file under node's type
 * stripping, with no build step.
 */

/** The longest a mend holds a turn back: the CLI's own connect limit, which a reconnect waits out too. */
export const MEND_MS = 30_000;

/** The system message each attempt is recorded as, stored as the session's other SDK messages are. */
export const MCP_MEND_SUBTYPE = "afk_mcp_mend";

/** One attempt at a server: its status before, and after, or the CLI's refusal. */
export interface McpMendAttempt {
  server: string;
  before: string;
  after: string | null;
  error?: string;
}

/** An attempt as the session's events hold it. */
export function mcpMendMessage(attempt: McpMendAttempt): { type: "system"; subtype: typeof MCP_MEND_SUBTYPE } & McpMendAttempt {
  return { type: "system", subtype: MCP_MEND_SUBTYPE, ...attempt };
}

/** What the mend asks of the CLI: the SDK `Query`'s own two calls, which a Kiro session offers too. */
export interface McpMendCli {
  mcpServerStatus(): Promise<readonly { name: string; status: string }[]>;
  reconnectMcpServer(name: string): Promise<void>;
}

/** The engine as a mend can ask it, or null where it has no MCP status to read. */
export function mendable(engine: object | null): McpMendCli | null {
  if (!engine) return null;
  const e = engine as Partial<McpMendCli>;
  return typeof e.mcpServerStatus === "function" && typeof e.reconnectMcpServer === "function" ? (engine as McpMendCli) : null;
}

export class McpMend {
  private running: Promise<string[]> | null = null;
  /** The servers the runner relays, by name: the only ones mended. */
  private readonly served: readonly string[];
  /** The CLI, once it is up; null before, or where its engine has no MCP status. */
  private readonly cli: () => McpMendCli | null;
  private readonly log: (...args: unknown[]) => void;
  /** Each attempt, for the hub to store. */
  private readonly record: (attempt: McpMendAttempt) => void;
  private readonly limitMs: number;

  // Fields set by hand: node's type stripping takes no parameter properties.
  constructor(
    served: readonly string[],
    cli: () => McpMendCli | null,
    log: (...args: unknown[]) => void,
    record: (attempt: McpMendAttempt) => void,
    limitMs = MEND_MS,
  ) {
    this.served = served;
    this.cli = cli;
    this.log = log;
    this.record = record;
    this.limitMs = limitMs;
  }

  /**
   * Reconnect every served server the CLI reports failed: the names it
   * brought back. A mend already under way is joined rather than repeated,
   * and the wait for it ends after the limit, whatever came of it.
   * Never throws: a mend that fails leaves the turn as it would have been.
   */
  mend(): Promise<string[]> {
    if (this.served.length === 0) return Promise.resolve([]);
    // The run is shared, and outlives a wait that gave up on it: no second
    // one starts beside it while it still runs.
    this.running ??= this.run().finally(() => {
      this.running = null;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<string[]>((resolve) => {
      timer = setTimeout(() => {
        this.log(`MCP mend: not done within ${this.limitMs / 1000} s; the turn goes ahead, and the next message tries again`);
        resolve([]);
      }, this.limitMs);
      (timer as { unref?: () => void }).unref?.();
    });
    return Promise.race([this.running, late]).finally(() => clearTimeout(timer));
  }

  private async run(): Promise<string[]> {
    const cli = this.cli();
    if (!cli) return [];
    let failed: string[];
    try {
      const statuses = await cli.mcpServerStatus();
      failed = statuses.filter((s) => s.status === "failed" && this.served.includes(s.name)).map((s) => s.name);
    } catch (e) {
      this.log("MCP mend: could not read the CLI's MCP servers:", e instanceof Error ? e.message : e);
      return [];
    }
    const mended: string[] = [];
    for (const name of failed) {
      try {
        await cli.reconnectMcpServer(name);
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        this.log(`MCP mend: ${name} had failed, and could not be reconnected:`, error);
        this.record({ server: name, before: "failed", after: await this.statusOf(cli, name), error });
        continue;
      }
      const after = await this.statusOf(cli, name);
      if (after === "connected") mended.push(name);
      this.log(`MCP mend: ${name} had failed, and reads ${after ?? "unknown"} after a reconnect`);
      this.record({ server: name, before: "failed", after });
    }
    return mended;
  }

  private async statusOf(cli: McpMendCli, name: string): Promise<string | null> {
    try {
      return (await cli.mcpServerStatus()).find((s) => s.name === name)?.status ?? null;
    } catch {
      return null;
    }
  }
}

/**
 * The runner's input to the CLI, one step after another (AFK-7566), so a
 * message held for a mend keeps its place. A step that rejects is logged and
 * the next still runs: a bare `then` chain would stay rejected for good, and
 * every later message to the session would be dropped with nothing said.
 */
export class InputOrder {
  private tail: Promise<void> = Promise.resolve();
  private readonly log: (...args: unknown[]) => void;

  constructor(log: (...args: unknown[]) => void) {
    this.log = log;
  }

  /** Run `step` once every step before it has settled; settles once it has, never rejecting. */
  next(step: () => unknown): Promise<void> {
    this.tail = this.tail.then(step).then(
      () => {},
      (e) => this.log("input: a step failed, and the next goes ahead:", e instanceof Error ? e.message : e),
    );
    return this.tail;
  }
}
