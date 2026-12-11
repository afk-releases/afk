/**
 * The runner's half of the wire (AFK-1094): how a session's runner speaks to
 * afk's server, over whatever carries its requests. `runner/runner.mts` is
 * wiring around this, so the suite can import the rules it holds and run
 * them against the server's own routes (`runner-channel.test.ts`), and
 * `scripts/rehearse-load.mts` speaks for its scripted runners through it
 * rather than through a copy of its own.
 *
 * Only the transport's rules live here: what a reply means (away, refused,
 * sent away), how long a call waits a server out, the outbox and its acks,
 * the hello's clock, and the pulling runner's inbox. What the runner does
 * with what it is told stays in the runner.
 *
 * A runner keeps the code it started with until its session ends, so the
 * wire these rules speak is versioned (`RUNNER_PROTOCOL`, still 1) and never
 * changed here. The runner runs this file under node's type stripping, so
 * only erasable TypeScript, and imports carry their `.ts`.
 */
import { randomUUID } from "node:crypto";
import http from "node:http";
import {
  PROTOCOL_HEADER,
  RUNNER_PROTOCOL,
  TOOLS_HEADER,
  CALL_ID_HEADER,
  HELLO_MS,
  VIA_HEADER,
  type HelloReply,
  type InboxItem,
  type InboxReply,
  type EventsReply,
  type OutboxEntry,
  type RunnerCallBody,
  type RunnerHello,
} from "./runner-protocol.ts";

/** One answer off the wire. */
export interface WireReply {
  status: number;
  body: string;
  /** The version of the tool list an MCP answer came from (AFK-783), where the server named one. */
  tools?: string;
}

/**
 * What carries a runner's requests to the server: plain HTTP from a runner
 * ({@link httpWire}), or the route handlers called in-process under test. A
 * server that is not there right now throws an error with a `code`, as
 * node's sockets do (`ECONNREFUSED`, `ECONNRESET`); any reply resolves.
 */
export interface Wire {
  /** `signal` aborts the request, destroying it where it is still in flight (AFK-3937). */
  request(method: string, path: string, body: string | Buffer, headers?: Record<string, string>, signal?: AbortSignal): Promise<WireReply>;
}

/**
 * HTTP to `server` as the session's runner: its bearer and protocol on every
 * request, with no timeout of its own, since a call may be held for as long
 * as a card is open. `redact` is applied to every string body on its way
 * out, so a secret the session printed never reaches the server (AFK-650).
 */
export function httpWire(server: URL, token: string, redact: (body: string) => string = (b) => b): Wire {
  const auth = `Bearer ${token}`;
  return {
    request(method, path, body, headers = {}, signal) {
      return new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: server.hostname,
            port: server.port,
            path,
            method,
            signal,
            headers: {
              "content-type": "application/json",
              authorization: auth,
              [PROTOCOL_HEADER]: String(RUNNER_PROTOCOL),
              ...headers,
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => {
              const tools = res.headers[TOOLS_HEADER];
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString("utf8"),
                tools: typeof tools === "string" ? tools : undefined,
              });
            });
            res.on("error", reject);
          },
        );
        req.on("error", reject);
        req.end(typeof body === "string" ? redact(body) : body);
      });
    },
  };
}

/** A server that no longer knows this runner: its session was revived under another, or is over. Final. */
export class Rejected extends Error {}

/** What one MCP call names beside its message: its id, the client's headers passed on, and the CLI's request it answers. */
export interface McpCall {
  id?: string;
  passed?: Record<string, string>;
  caller?: AbortSignal;
}

/** A call whose caller has gone (AFK-11490): never sent again, and its request in flight destroyed. */
export class CallerGone extends Error {}

/**
 * Aborts once `res`, the answer to a CLI's request, closes before it has
 * been written whole (AFK-11490): the CLI hung up, as it does when the
 * subagent or turn that made the call is stopped.
 */
export function callerOf(res: http.ServerResponse): AbortSignal {
  const controller = new AbortController();
  res.once("close", () => {
    if (!res.writableFinished) controller.abort();
  });
  return controller.signal;
}

/** An MCP call's headers: the client's passed on, and its id, a new one where it names none. */
function mcpHeaders(call: McpCall): Record<string, string> {
  return { ...call.passed, [CALL_ID_HEADER]: call.id ?? randomUUID() };
}

/** Throws {@link CallerGone} once the CLI's request for the call has closed. */
function stillAsked(caller: AbortSignal | undefined, headers: Record<string, string>): void {
  if (caller?.aborted) throw new CallerGone(`the CLI's request for call ${headers[CALL_ID_HEADER]} closed, so it is not sent again`);
}

/** A wait between tries, cut short once `caller` aborts. */
function pause(ms: number, caller: AbortSignal | undefined): Promise<void> {
  return caller ? abortableSleep(ms, caller) : sleep(ms);
}

/** An exchange given up on at its deadline (AFK-3937): never retried, and its request destroyed. */
export class GaveUp extends Error {}

/** A body the server refused as too large, a 413 (AFK-4077): never retried as it is. */
export class TooLarge extends Error {}

/** A server that is not there right now, rather than one that said no. */
export function away(e: unknown): boolean {
  return e instanceof Error && "code" in e && !(e instanceof Rejected);
}

/** A reply that is the server not ready, or between processes: a 5xx (a door's 504 too), a 404 or a 409. Waited out. */
function waitable(status: number): boolean {
  return status >= 500 || status === 404 || status === 409;
}

/** The most outbox entries one events batch carries. */
const BATCH = 200;

/**
 * How long the outbox gathers after its first entry before it posts
 * (AFK-11118): what the CLI writes in a burst goes in one batch. Entries
 * queued while a post is in flight go in the next one, as before.
 */
export const OUTBOX_GATHER_MS = 100;

/**
 * How long an entry nothing in afk reads waits for company (AFK-12558): the
 * CLI's `thinking_tokens` and `tool_progress`, about a second apart while it
 * thinks or a tool runs, were alone in nearly half of a busy hour's posts.
 * Each goes with the next entry that wakes the sender, or after this long.
 * Replaying the hub's busy hour of 30 Nov 2026, 5 s left about 62% of the
 * posts and 10 s only 59%, so a longer wait buys little; nothing in afk
 * reads these counts, so their 5 s delay costs no viewer anything.
 */
export const OUTBOX_WAIT_MS = 5_000;

/** An entry that waits up to {@link OUTBOX_WAIT_MS} rather than waking the sender: a progress count nothing in afk reads. */
export function waitsForCompany(entry: Omit<OutboxEntry, "seq">): boolean {
  if (!("message" in entry)) return false;
  const m = entry.message as { type?: unknown; subtype?: unknown } | null;
  return m?.type === "tool_progress" || (m?.type === "system" && m.subtype === "thinking_tokens");
}

/**
 * How long the outbox gathers while nobody has the session on screen
 * (AFK-13190, AFK-13779). Each post costs the hub's leader about the same
 * whatever it carries: on 11 Dec 2026 a post held the leader's thread
 * 4.17 ms, two thirds of its CPU in the work every post does before and
 * after its store (`thread-share`'s parts), so only fewer posts cut it.
 * The server's answer to each post says whether a browser has the session
 * on screen (`EventsReply.watched`); while one does, or the answer doesn't
 * say, everything goes after {@link OUTBOX_GATHER_MS} as before, so a
 * viewer's transcript never lags. While nobody does, what the CLI writes
 * waits until this long after the oldest of it, unless it holds what ends
 * a gather (`endsGather`). Binning that hour's stored rows by session, a
 * 2 s gather left about 76% of the posts and 5 s about 47%: what nobody
 * watches reaches the board up to 5 s late, and nothing waits on it sooner.
 */
export const OUTBOX_UNWATCHED_MS = 5_000;

/**
 * An entry that ends an unwatched gather (AFK-13779): a turn's `result`,
 * which brings the session to rest, and the stream's `end`, which the
 * runner waits to see drained before it exits.
 */
export function endsGather(entry: Omit<OutboxEntry, "seq">): boolean {
  if (!("message" in entry)) return true;
  return (entry.message as { type?: unknown } | null)?.type === "result";
}

/** What a hello says, bar its `seq`: what makes one due before {@link HELLO_MS} (AFK-11118). */
function helloKey(body: RunnerHello): string {
  return JSON.stringify({ ...body, seq: undefined });
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A 2xx reply's body, read as JSON; one that isn't says so, with its status and how it began. */
function parsed(reply: WireReply, path: string): unknown {
  if (!reply.body) return null;
  try {
    return JSON.parse(reply.body);
  } catch {
    throw new Error(`the server answered ${path} with ${reply.status} and a body that is not JSON: ${reply.body.slice(0, 200)}`);
  }
}

/** A sleep that ends early once `signal` aborts. */
function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((r) => {
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      r();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * How long a runner goes on saying hello to nobody (AFK-654). A server
 * restarting is away for seconds and a release for a minute or two, and
 * the runner holds its session through that. Past these it is taken to be
 * gone for good: a runner whose server never took a hello at all (a spawn
 * whose server died with it, the suite's own runners) leaves after two
 * minutes; one that was adopted leaves after half an hour, and the next
 * server's boot sweep revives its session (AFK-658). The half hour outwaits
 * the longest hub install, whose roll is the longest a hub is away by plan:
 * 123 delivered to the hub took 3.3 minutes at the median, 11.6 at the 95th
 * percentile and 21.8 at the longest (deliveries, confirmed to finished,
 * 14 Oct to 23 Nov 2026). Two minutes is enough for one never heard, since
 * no server adopted its session and its leaving strands nobody's work.
 */
export const NEVER_HEARD_MS = 2 * 60_000;
export const UNHEARD_MS = 30 * 60_000;

/** What a hello came to: the tool lists' versions the server named, or why the runner should go. */
export interface HelloOutcome {
  tools?: HelloReply["tools"];
  leave?: string;
}

/** A pulling runner's answer to one item of its inbox. */
export type Asked = (route: InboxItem["route"], body: unknown) => Promise<unknown>;

/** How long a retry waits for a server that is away: `firstMs`, doubling to `capMs`. */
export interface RetrySchedule {
  firstMs: number;
  capMs: number;
}

/** The runner's: 250 ms, doubling to 5 s. */
export const RETRY_SCHEDULE: RetrySchedule = { firstMs: 250, capMs: 5_000 };

/**
 * One runner's channel to its server. Everything goes through a {@link Wire}
 * under `/api/runner/<session id>/`. `retry` is how {@link until} and
 * {@link mcp} wait out a server that is away; the runner leaves it at
 * {@link RETRY_SCHEDULE}, and a test sets its own (AFK-11633).
 */
export class ServerChannel {
  readonly base: string;
  private wire: Wire;
  private retry: RetrySchedule;

  /** The last sequence number the outbox has issued. */
  seq = 0;
  /** The highest the server has said it applied. */
  acked = 0;
  private outbox: OutboxEntry[] = [];
  private wakeSender: (() => void) | null = null;
  private onDrained: (() => void)[] = [];
  /** Whether the outbox holds an entry that wakes the sender, or one that has waited {@link OUTBOX_WAIT_MS}. */
  private due = false;
  /** Ends the wait of the oldest entry queued since the last post that is waiting for company. */
  private waitTimer: ReturnType<typeof setTimeout> | null = null;
  /** Whether the server's last answer said a browser has the session on screen, or didn't say (AFK-13190). */
  private watched = true;
  /** When each entry still in the outbox was queued, by its sequence number. */
  private queuedAt = new Map<number, number>();
  /** Ends an unwatched gather, where one is running: what ends one was queued. */
  private endGather: (() => void) | null = null;
  /** The last sequence number an `afk-tool` call hurried (AFK-13779): nothing up to it is gathered. */
  private hurried = 0;

  private started = Date.now();
  private lastHeard: number | null = null;
  /** What the last hello a server took said, bar its `seq`, and when (AFK-11118). */
  private said: { key: string; at: number } | null = null;
  /** Whether a route answered 409 since that hello: a server that has no link for this runner. */
  private helloAsked = false;

  constructor(wire: Wire, sessionId: string, opts: { retry?: RetrySchedule } = {}) {
    this.wire = wire;
    this.base = `/api/runner/${sessionId}`;
    this.retry = opts.retry ?? RETRY_SCHEDULE;
  }

  /**
   * One request to a route of this session's, as it is: no retry. A 409 on
   * any route but the hello is a server that holds no link for this runner
   * and asks it to say hello first (`runnerRoute`), so the next look says
   * one ({@link helloDue}, AFK-11118).
   */
  async request(method: string, route: string, body: string | Buffer, headers: Record<string, string> = {}, signal?: AbortSignal): Promise<WireReply> {
    const reply = await (signal ? this.wire.request(method, `${this.base}/${route}`, body, headers, signal) : this.wire.request(method, `${this.base}/${route}`, body, headers));
    if (reply.status === 409 && route !== "hello") this.helloAsked = true;
    return reply;
  }

  /** One POST to a route of this session's, as it is: no retry. */
  post(route: string, body: string, headers: Record<string, string> = {}, signal?: AbortSignal): Promise<WireReply> {
    return this.request("POST", route, body, headers, signal);
  }

  /**
   * POST until a server answers. A connection refused or reset, or a 5xx
   * from a server still booting (or a door's cut, a 504), is the server
   * being away, and the call waits it out on the channel's retry schedule.
   * A 401 or 403 is a server that no longer knows this runner, and is final
   * ({@link Rejected}); a 413 is a body past the route's cap, and throws
   * {@link TooLarge} so the caller can send less.
   *
   * With `giveUpMs`, the call stops there (AFK-3937): the request in flight
   * is destroyed and no retry follows, so an exchange given up on never
   * reaches the server after one sent since, and it throws {@link GaveUp}.
   */
  async until(route: string, body: unknown, headers: Record<string, string> = {}, opts: { giveUpMs?: number } = {}): Promise<unknown> {
    const text = JSON.stringify(body);
    const giveUp = opts.giveUpMs === undefined ? null : new AbortController();
    const timer = giveUp && setTimeout(() => giveUp.abort(), opts.giveUpMs);
    const gaveUp = () => new GaveUp(`the server did not answer ${this.base}/${route} within ${(opts.giveUpMs ?? 0) / 1000} s`);
    let wait = this.retry.firstMs;
    try {
      for (;;) {
        if (giveUp?.signal.aborted) throw gaveUp();
        try {
          const reply = await this.post(route, text, headers, giveUp?.signal);
          if (reply.status === 401 || reply.status === 403) throw new Rejected(`the server refused ${this.base}/${route}: ${reply.status} ${reply.body.slice(0, 200)}`);
          if (reply.status >= 200 && reply.status < 300) return parsed(reply, `${this.base}/${route}`);
          if (reply.status === 413) throw new TooLarge(`the server refused ${this.base}/${route} as too large: ${text.length} characters`);
          if (!waitable(reply.status)) {
            throw new Error(`the server refused ${this.base}/${route}: ${reply.status} ${reply.body.slice(0, 200)}`);
          }
        } catch (e) {
          if (giveUp?.signal.aborted) throw gaveUp();
          if (!away(e)) throw e;
        }
        await (giveUp ? abortableSleep(wait, giveUp.signal) : sleep(wait));
        wait = Math.min(wait * 2, this.retry.capMs);
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /* ---------- the outbox ---------- */

  /** Queue an entry under the next sequence number. */
  send(entry: Omit<OutboxEntry, "seq">) {
    this.outbox.push({ ...entry, seq: ++this.seq } as OutboxEntry);
    this.queuedAt.set(this.seq, Date.now());
    if (endsGather(entry)) this.endGather?.();
    if (!waitsForCompany(entry)) this.dueNow();
    else if (!this.due) this.startWait();
  }

  /** Starts the wait of what waits for company, where none is running. */
  private startWait() {
    this.waitTimer ??= setTimeout(() => this.dueNow(), OUTBOX_WAIT_MS);
  }

  /** The outbox is due to post: what waits for company goes with it. */
  private dueNow() {
    if (this.waitTimer) clearTimeout(this.waitTimer);
    this.waitTimer = null;
    this.due = true;
    this.wakeSender?.();
  }

  /** How many entries no server has acknowledged yet. */
  get pending(): number {
    return this.outbox.length;
  }

  /** Resolves once the outbox is empty: at once where it already is. */
  drained(): Promise<void> {
    if (this.outbox.length === 0) return Promise.resolve();
    return new Promise((r) => this.onDrained.push(r));
  }

  /**
   * The one sender, in order, so the server sees the stream as the CLI wrote
   * it: up to 200 entries a batch, always from the oldest unacknowledged,
   * dropping what the server says it applied. Runs until the server sends
   * this runner away, which is when it returns.
   *
   * A batch refused as too large (AFK-8117) is sent again at half the size,
   * down to one entry, and each batch taken lets the size double back
   * towards 200. One entry refused alone is dropped, said in `log`: the
   * server moves past the gap in the sequence, recording it as
   * `runner_gap`, rather than the outbox waiting on it for good.
   */
  async deliver(log: (...args: unknown[]) => void = () => {}): Promise<void> {
    let size = BATCH;
    for (;;) {
      if (this.outbox.length === 0 || !this.due) {
        await this.untilDue();
        continue;
      }
      await this.gather();
      const batch = this.outbox.slice(0, size);
      try {
        const reply = (await this.until("events", { events: batch })) as EventsReply;
        this.watched = reply.watched !== false;
        this.applied(reply.acked);
        size = Math.min(size * 2, BATCH);
      } catch (e) {
        if (e instanceof Rejected) return;
        if (e instanceof TooLarge) {
          size = this.refusedAsTooLarge(batch, size, log);
          continue;
        }
        log("could not hand over events:", e);
        await sleep(1_000);
      }
    }
  }

  /** Until the sender is woken, telling those waiting for an empty outbox first. */
  private async untilDue() {
    if (this.outbox.length === 0) for (const r of this.onDrained.splice(0)) r();
    await new Promise<void>((r) => (this.wakeSender = r));
    this.wakeSender = null;
    // What the CLI writes together goes in one post (AFK-11118): every
    // post costs the server's thread about the same, whatever it carries.
    await sleep(OUTBOX_GATHER_MS);
  }

  /**
   * An `afk-tool` call is on its way (AFK-13779): what the outbox holds goes
   * after {@link OUTBOX_GATHER_MS}, ungathered. The server places the call
   * under the shell call that made it once that call's message is stored,
   * and waits only `SHELL_WAIT` for it, so a gathered Bash call would leave
   * the call unplaced.
   */
  private hurry() {
    this.hurried = this.seq;
    this.endGather?.();
  }

  /**
   * While nobody has the session on screen, wait until
   * {@link OUTBOX_UNWATCHED_MS} after the oldest entry in the outbox was
   * queued (AFK-13190, AFK-13779). What ends a gather (`endsGather`), queued
   * before or during the wait, ends it, and goes after
   * {@link OUTBOX_GATHER_MS}, with the rest of its burst, as does
   * {@link hurry}.
   */
  private async gather() {
    if (this.watched) return;
    if (this.outbox.some(endsGather) || this.outbox[0].seq <= this.hurried) return;
    const left = (this.queuedAt.get(this.outbox[0].seq) ?? 0) + OUTBOX_UNWATCHED_MS - Date.now();
    if (left <= 0) return;
    const ended = await new Promise<boolean>((r) => {
      const timer = setTimeout(() => {
        this.endGather = null;
        r(false);
      }, left);
      this.endGather = () => {
        clearTimeout(timer);
        this.endGather = null;
        r(true);
      };
    });
    if (ended) await sleep(OUTBOX_GATHER_MS);
  }

  /**
   * The server applied everything up to `acked`: it leaves the outbox, and
   * what is left waits as it would have, due where anything left wakes the
   * sender (AFK-12558).
   */
  private applied(acked: number) {
    this.acked = Math.max(this.acked, acked);
    while (this.outbox.length > 0 && this.outbox[0].seq <= this.acked) this.queuedAt.delete(this.outbox.shift()!.seq);
    this.left();
  }

  /** Entries left the outbox: what is left is due only where some of it wakes the sender, and otherwise waits. */
  private left() {
    if (this.outbox.some((e) => !waitsForCompany(e))) return;
    this.due = false;
    if (this.outbox.length > 0) this.startWait();
    else if (this.waitTimer) {
      clearTimeout(this.waitTimer);
      this.waitTimer = null;
    }
  }

  /** A batch refused as too large (AFK-8117): the size to send next, and one entry refused alone dropped. */
  private refusedAsTooLarge(batch: OutboxEntry[], size: number, log: (...args: unknown[]) => void): number {
    if (batch.length > 1) return Math.ceil(batch.length / 2);
    const [entry] = batch;
    log(`dropping event ${entry.seq}: the server refused it alone as too large (${JSON.stringify(entry).length} characters)`);
    if (this.outbox[0] === entry) {
      this.outbox.shift();
      this.queuedAt.delete(entry.seq);
      this.left();
    }
    return size;
  }

  /* ---------- calls ---------- */

  /**
   * A hook or permission call, held while the server is away and sent again
   * under one id, so a resend after a cut joins the call already running
   * (AFK-1115). Aborted, the call is cancelled by that id.
   */
  async call(body: RunnerCallBody, signal?: AbortSignal): Promise<unknown> {
    const id = randomUUID();
    const onAbort = () => void this.until("call", { id, kind: "cancel" }).catch(() => {});
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const reply = (await this.until("call", { ...body, id })) as { result: unknown };
      return reply.result;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * One MCP message for one of the session's servers, held while the server
   * is away and sent again under one call id, so a tool call is run once
   * (AFK-654). Unlike {@link until}, any answer short of a waitable one is
   * the CLI's to read, a 401 included: the MCP client reports it, and the
   * hello is what sends the runner away. `passed` are the client's headers
   * the server is to see, `afk-tool`'s mark (AFK-7502), and `id` the call's
   * own, a new one where it names none.
   *
   * `caller` aborts once the CLI's request for the call has gone
   * (AFK-11490, Verification standard 2.55): the post in flight is
   * destroyed, nothing is sent again, and it throws {@link CallerGone}. A
   * call the server is running goes on there to its end, and its kept
   * result answers the same call id if it is ever asked again. What ends a
   * call that takes each server it reaches down is the server's word:
   * `RunnerLink.mcp` answers it failed once two servers have lost it.
   */
  async mcp(name: string, text: string, call: McpCall = {}): Promise<WireReply> {
    if (call.passed?.[VIA_HEADER]) this.hurry();
    const route = `mcp/${encodeURIComponent(name)}`;
    const headers = mcpHeaders(call);
    const { caller } = call;
    let wait = this.retry.firstMs;
    for (;;) {
      stillAsked(caller, headers);
      try {
        const reply = await this.post(route, text, headers, caller);
        if (!waitable(reply.status)) return reply;
      } catch (e) {
        stillAsked(caller, headers);
        if (!away(e)) throw e;
      }
      await pause(wait, caller);
      wait = Math.min(wait * 2, this.retry.capMs);
    }
  }

  /* ---------- hello ---------- */

  /**
   * Whether a hello is due at a look (AFK-11118): none taken yet, or the last
   * was {@link HELLO_MS} ago, or what this one says differs from it (its
   * `seq` aside, which every post moves), or a route answered 409 since. A
   * hello a server didn't take leaves the next look due, so a runner whose
   * server is away or not yet wired says hello at every look, as it did at
   * every two seconds before.
   */
  helloDue(body: RunnerHello, now = Date.now()): boolean {
    if (!this.said || this.helloAsked) return true;
    return now - this.said.at >= HELLO_MS || this.said.key !== helloKey(body);
  }

  /**
   * Say hello once, and judge the clock: a server that sends this runner
   * away, has no runner routes (a 404: an older afk, or another process on
   * the port), or has not taken a hello for too long (see
   * {@link NEVER_HEARD_MS}) is a reason to `leave`. Away, it says nothing:
   * the next hello finds it, or the one after.
   */
  async hello(body: RunnerHello): Promise<HelloOutcome> {
    const outcome: HelloOutcome = {};
    try {
      const reply = await this.post("hello", JSON.stringify(body));
      if (reply.status === 401 || reply.status === 403) return { leave: "the server no longer knows this runner" };
      if (reply.status === 404) return { leave: "the server at its address has no runner routes" };
      if (reply.status < 300) {
        this.lastHeard = Date.now();
        this.said = { key: helloKey(body), at: this.lastHeard };
        this.helloAsked = false;
        try {
          outcome.tools = (JSON.parse(reply.body) as Partial<HelloReply>).tools;
        } catch {
          // A server from before answers with no versions.
        }
      }
    } catch {
      // The server is away.
    }
    const since = Date.now() - (this.lastHeard ?? this.started);
    if (since > (this.lastHeard === null ? NEVER_HEARD_MS : UNHEARD_MS)) {
      outcome.leave = `no server has taken a hello for ${Math.round(since / 60_000)} minutes`;
    }
    return outcome;
  }

  /* ---------- a pulling runner's inbox (AFK-639) ---------- */

  /**
   * What the server would have posted to a dialled runner's port, taken by
   * long poll, each answered on the poll after. Answers are sent until a
   * poll is taken, and an item already handled is skipped, so a poll whose
   * answer is lost on the way (a door's cut) costs nothing. Runs until
   * `going` says the runner is leaving, or the server sends it away, which
   * is what it returns.
   */
  async pull(asked: Asked, going: () => boolean): Promise<"rejected" | "going"> {
    let after = 0;
    let replies: { id: string; reply: unknown }[] = [];
    while (!going()) {
      try {
        const reply = await this.post("inbox", JSON.stringify({ after, replies }));
        if (reply.status === 401 || reply.status === 403) return "rejected";
        if (reply.status === 200) {
          replies = [];
          for (const item of (JSON.parse(reply.body) as InboxReply).items) {
            if (item.seq <= after) continue;
            after = item.seq;
            replies.push({ id: item.id, reply: await asked(item.route, item.body) });
          }
          // Answered now rather than at the next item, so the server isn't kept waiting on a quiet inbox.
          if (replies.length > 0) continue;
        } else await sleep(1_000);
      } catch {
        await sleep(1_000);
      }
    }
    return "going";
  }
}
