import { afterEach, describe, expect, it, vi } from "vitest";
import { OUTBOX_GATHER_MS, OUTBOX_UNWATCHED_MS, OUTBOX_WAIT_MS, ServerChannel, type Wire } from "./runner-channel";
import { HELLO_LOOK_MS, HELLO_MS, RUNNER_PROTOCOL, VIA_COMMAND, VIA_HEADER, type RunnerHello } from "./runner-protocol";

/**
 * What a working session's runner sends its server in a minute (AFK-11118):
 * every request costs the hub's thread about the same whatever it carries,
 * so the count is what holds the runners' share of it. A runner looks every
 * HELLO_LOOK_MS, as `runner/runner.mts` does, saying hello only where one is
 * due, while its CLI writes a burst of three messages 20 ms apart every two
 * seconds. Main sent 30 hellos and 90 outbox posts in that minute.
 */

const PULLING: RunnerHello = { protocol: RUNNER_PROTOCOL, pid: 1, cliPid: 2, port: 0, seq: 0, busy: true, takes: true, received: [], pull: true, pages: [] };

/**
 * A server that takes everything, counting each POST by its route; `refuse`
 * answers a route 409 the next time. `watched` is what its answer to a post
 * says of the session's viewers, left out where undefined, as a server from
 * before AFK-13190 leaves it.
 */
function counting(opts: { watched?: boolean } = {}) {
  const sent: Record<string, number> = {};
  let acked = 0;
  const refuse = new Set<string>();
  const wire: Wire = {
    async request(_method, path, body) {
      const route = path.split("/").pop()!;
      sent[route] = (sent[route] ?? 0) + 1;
      if (refuse.delete(route)) return { status: 409, body: JSON.stringify({ error: "say hello first" }) };
      if (route === "events") {
        for (const e of (JSON.parse(String(body)) as { events: { seq: number }[] }).events) acked = Math.max(acked, e.seq);
        return { status: 200, body: JSON.stringify({ acked, watched: opts.watched }) };
      }
      return { status: 200, body: JSON.stringify({ ok: true, tools: {} }) };
    },
  };
  return { wire, sent, refuse };
}

/**
 * The runner's look, as `runner/runner.mts` makes it: a hello only where one
 * is due. A channel from before had no `helloDue`, and its runner said one at
 * every look.
 */
async function look(channel: ServerChannel, body: RunnerHello) {
  const said = { ...body, seq: channel.seq };
  const due = (channel as Partial<Pick<ServerChannel, "helloDue">>).helloDue;
  if (due ? due.call(channel, said) : true) await channel.hello(said);
}

it("looks every two seconds, as a runner said hello before (AFK-11118)", () => {
  expect(HELLO_LOOK_MS).toBe(2_000);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a working session's runner over a minute (AFK-11118)", () => {
  it("says about six hellos and posts once a burst, where it said thirty and posted each message", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const { wire, sent } = counting();
    const channel = new ServerChannel(wire, "s");
    void channel.deliver();
    await look(channel, PULLING);
    // The runner's look, two seconds apart, as its hellos were before HELLO_LOOK_MS.
    const looks = setInterval(() => void look(channel, PULLING), 2_000);
    let written = 0;
    for (let t = 0; t < 60_000; t += 2_000) {
      for (let i = 0; i < 3; i++) {
        channel.send({ message: { type: "assistant", n: ++written } });
        await vi.advanceTimersByTimeAsync(20);
      }
      await vi.advanceTimersByTimeAsync(2_000 - 60);
    }
    clearInterval(looks);
    await channel.drained();
    expect(written).toBe(90);
    // One at the start and one each ten seconds after.
    expect(sent.hello).toBeLessThanOrEqual(7);
    expect(sent.events).toBe(30);
  });

  it("says hello at the next look once what it says changes, and not before", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { wire, sent } = counting();
    const channel = new ServerChannel(wire, "s");
    await look(channel, PULLING);
    vi.advanceTimersByTime(HELLO_LOOK_MS);
    await look(channel, PULLING);
    expect(sent.hello).toBe(1);
    // A seq moved by the outbox is no change.
    channel.send({ message: { type: "assistant" } });
    await look(channel, PULLING);
    expect(sent.hello).toBe(1);
    await look(channel, { ...PULLING, busy: false });
    expect(sent.hello).toBe(2);
    await look(channel, { ...PULLING, busy: false, pages: [{ id: "p", url: "http://example.test/" }] as never });
    expect(sent.hello).toBe(3);
    vi.advanceTimersByTime(HELLO_MS);
    await look(channel, { ...PULLING, busy: false, pages: [{ id: "p", url: "http://example.test/" }] as never });
    expect(sent.hello).toBe(4);
  });

  it("says hello at the next look once any route answers 409, and at every look until a server takes one", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { wire, sent, refuse } = counting();
    const channel = new ServerChannel(wire, "s");
    await look(channel, PULLING);
    expect(sent.hello).toBe(1);
    // A restarted server that holds no link for this runner asks it to say hello first.
    refuse.add("memory");
    const exchange = channel.until("memory", { put: [], delete: [] });
    await vi.advanceTimersByTimeAsync(1_000);
    await exchange;
    // A standby not yet wired answers the hello 409 too: it isn't taken, so the next look says another.
    refuse.add("hello");
    await look(channel, PULLING);
    expect(sent.hello).toBe(2);
    await look(channel, PULLING);
    expect(sent.hello).toBe(3);
    await look(channel, PULLING);
    expect(sent.hello).toBe(3);
  });

  it("posts a minute of thinking with the CLI's messages and each OUTBOX_WAIT_MS, not each count alone (AFK-12558)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { wire, sent } = counting();
    const channel = new ServerChannel(wire, "s");
    void channel.deliver();
    // A count of thinking tokens, or a running tool's progress, each second;
    // a message from the CLI each ten.
    for (let s = 1; s <= 60; s++) {
      channel.send({ message: s % 2 ? { type: "system", subtype: "thinking_tokens", estimated_tokens: s * 50 } : { type: "tool_progress", elapsed_time_seconds: s } });
      if (s % 10 === 0) channel.send({ message: { type: "assistant", n: s } });
      await vi.advanceTimersByTimeAsync(1_000);
    }
    await vi.advanceTimersByTimeAsync(OUTBOX_WAIT_MS);
    await channel.drained();
    expect(channel.acked).toBe(66);
    // Main posted each second: 60.
    expect(sent.events).toBe(12);
  });

  it("holds a count alone for OUTBOX_WAIT_MS, and posts it at once with the next message (AFK-12558)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { wire, sent } = counting();
    const channel = new ServerChannel(wire, "s");
    void channel.deliver();
    channel.send({ message: { type: "system", subtype: "thinking_tokens", estimated_tokens: 50 } });
    await vi.advanceTimersByTimeAsync(OUTBOX_WAIT_MS - 1);
    expect(sent.events).toBeUndefined();
    await vi.advanceTimersByTimeAsync(OUTBOX_GATHER_MS + 1);
    expect(sent.events).toBe(1);
    channel.send({ message: { type: "tool_progress", elapsed_time_seconds: 1 } });
    await vi.advanceTimersByTimeAsync(1_000);
    channel.send({ message: { type: "user", n: 1 } });
    await vi.advanceTimersByTimeAsync(OUTBOX_GATHER_MS);
    await channel.drained();
    expect(sent.events).toBe(2);
    expect(channel.acked).toBe(3);
  });

  it("gathers what the CLI writes within OUTBOX_GATHER_MS into one post", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { wire, sent } = counting();
    const channel = new ServerChannel(wire, "s");
    void channel.deliver();
    channel.send({ message: { type: "assistant", n: 1 } });
    await vi.advanceTimersByTimeAsync(OUTBOX_GATHER_MS / 2);
    channel.send({ message: { type: "user", n: 2 } });
    await vi.advanceTimersByTimeAsync(OUTBOX_GATHER_MS);
    await channel.drained();
    expect(sent.events).toBe(1);
    expect(channel.acked).toBe(2);
  });
});

describe("a thinking CLI's stream over a minute (AFK-13190)", () => {
  /**
   * What a thinking CLI writes in a minute: a delta every 250 ms, a count of
   * its thinking tokens each second, and a whole message each ten seconds.
   * Main posted each delta after OUTBOX_GATHER_MS: 240 posts.
   */
  async function aMinute(watched?: boolean): Promise<{ posts: number; acked: number }> {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { wire, sent } = counting({ watched });
    const channel = new ServerChannel(wire, "s");
    void channel.deliver();
    for (let q = 1; q <= 240; q++) {
      channel.send({ message: { type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "…" } } } });
      if (q % 4 === 0) channel.send({ message: { type: "system", subtype: "thinking_tokens", estimated_tokens: q * 10 } });
      if (q % 40 === 0) channel.send({ message: { type: "assistant", n: q } });
      await vi.advanceTimersByTimeAsync(250);
    }
    await vi.advanceTimersByTimeAsync(OUTBOX_WAIT_MS);
    await channel.drained();
    return { posts: sent.events ?? 0, acked: channel.acked };
  }

  // 31 posts while a whole message ended each gather (AFK-13190); 13 once
  // it gathers too (AFK-13779): one each 5 s, and the last.
  it("posts what it writes each OUTBOX_UNWATCHED_MS while nobody has the session on screen", async () => {
    const { posts, acked } = await aMinute(false);
    expect(acked).toBe(306);
    expect(posts).toBe(13);
  });

  it("posts each delta after OUTBOX_GATHER_MS while a browser has the session on screen", async () => {
    expect(await aMinute(true)).toEqual({ posts: 240, acked: 306 });
  });

  it("posts each delta after OUTBOX_GATHER_MS where the server's answer doesn't say", async () => {
    expect(await aMinute(undefined)).toEqual({ posts: 240, acked: 306 });
  });

  /**
   * A channel whose first post has learnt what the server says of the
   * session's viewers, and posted: the gathers below start from there.
   */
  async function learnt(watched?: boolean) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { wire, sent } = counting({ watched });
    const channel = new ServerChannel(wire, "s");
    void channel.deliver();
    channel.send({ message: { type: "user", n: 0 } });
    await vi.advanceTimersByTimeAsync(OUTBOX_GATHER_MS);
    expect(sent.events).toBe(1);
    return { channel, sent };
  }

  // AFK-13190 ended a gather at anything but what streams, an assistant
  // message among it. Since AFK-13779 everything gathers while nobody
  // watches, and only a turn's result or the stream's end ends a gather.
  it("gathers an assistant message OUTBOX_UNWATCHED_MS while nobody has the session on screen (AFK-13779)", async () => {
    const { channel, sent } = await learnt(false);
    channel.send({ message: { type: "assistant", n: 1 } });
    await vi.advanceTimersByTimeAsync(OUTBOX_UNWATCHED_MS / 2);
    channel.send({ message: { type: "user", n: 2 } });
    await vi.advanceTimersByTimeAsync(OUTBOX_UNWATCHED_MS / 2 - 1);
    expect(sent.events).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent.events).toBe(2);
    expect(channel.acked).toBe(3);
  });

  it("ends a gather at a turn's result, and posts it with its burst (AFK-13779)", async () => {
    const { channel, sent } = await learnt(false);
    channel.send({ message: { type: "stream_event", event: { type: "content_block_delta" } } });
    channel.send({ message: { type: "assistant", n: 1 } });
    await vi.advanceTimersByTimeAsync(OUTBOX_UNWATCHED_MS / 2);
    expect(sent.events).toBe(1);
    channel.send({ message: { type: "result", subtype: "success" } });
    await vi.advanceTimersByTimeAsync(OUTBOX_GATHER_MS / 2);
    channel.send({ message: { type: "system", subtype: "status", status: null } });
    await vi.advanceTimersByTimeAsync(OUTBOX_GATHER_MS);
    expect(sent.events).toBe(2);
    expect(channel.acked).toBe(5);
  });

  it("ends a gather at the stream's end, so the runner's drain waits on no gather (AFK-13779)", async () => {
    const { channel, sent } = await learnt(false);
    channel.send({ message: { type: "assistant", n: 1 } });
    await vi.advanceTimersByTimeAsync(OUTBOX_UNWATCHED_MS / 2);
    channel.send({ end: {} });
    await vi.advanceTimersByTimeAsync(OUTBOX_GATHER_MS);
    expect(sent.events).toBe(2);
    expect(channel.acked).toBe(3);
  });

  it("posts a result queued before the gather at once, after OUTBOX_GATHER_MS (AFK-13779)", async () => {
    const { channel, sent } = await learnt(false);
    channel.send({ message: { type: "assistant", n: 1 } });
    channel.send({ message: { type: "result", subtype: "success" } });
    await vi.advanceTimersByTimeAsync(OUTBOX_GATHER_MS);
    expect(sent.events).toBe(2);
  });

  // The server places an afk-tool call under the stored Bash call that made
  // it, waiting only SHELL_WAIT (3 s) for it (runner-link.ts).
  it("posts what it gathered after OUTBOX_GATHER_MS once an afk-tool call comes, inside a gather or before it (AFK-13779)", async () => {
    const { channel, sent } = await learnt(false);
    channel.send({ message: { type: "assistant", n: 1 } });
    await vi.advanceTimersByTimeAsync(OUTBOX_UNWATCHED_MS / 2);
    void channel.mcp("afk", "{}", { passed: { [VIA_HEADER]: VIA_COMMAND } });
    await vi.advanceTimersByTimeAsync(OUTBOX_GATHER_MS);
    expect(sent.events).toBe(2);
    channel.send({ message: { type: "assistant", n: 2 } });
    void channel.mcp("afk", "{}", { passed: { [VIA_HEADER]: VIA_COMMAND } });
    await vi.advanceTimersByTimeAsync(OUTBOX_GATHER_MS);
    expect(sent.events).toBe(3);
    expect(channel.acked).toBe(3);
  });

  it("gathers on through the CLI's own tool calls, which carry no afk-tool mark (AFK-13779)", async () => {
    const { channel, sent } = await learnt(false);
    channel.send({ message: { type: "assistant", n: 1 } });
    void channel.mcp("afk", "{}");
    await vi.advanceTimersByTimeAsync(OUTBOX_UNWATCHED_MS - 1);
    expect(sent.events).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent.events).toBe(2);
  });

  it.each([true, undefined])("posts an assistant message after OUTBOX_GATHER_MS where the answer says watched is %s (AFK-13779)", async (watched) => {
    const { channel, sent } = await learnt(watched);
    channel.send({ message: { type: "assistant", n: 1 } });
    await vi.advanceTimersByTimeAsync(OUTBOX_GATHER_MS);
    expect(sent.events).toBe(2);
  });

  it("posts a lone delta OUTBOX_UNWATCHED_MS after it was queued", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { wire, sent } = counting({ watched: false });
    const channel = new ServerChannel(wire, "s");
    void channel.deliver();
    channel.send({ message: { type: "user", n: 0 } });
    await vi.advanceTimersByTimeAsync(OUTBOX_GATHER_MS);
    channel.send({ message: { type: "stream_event", event: { type: "content_block_delta" } } });
    await vi.advanceTimersByTimeAsync(OUTBOX_UNWATCHED_MS - 1);
    expect(sent.events).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await channel.drained();
    expect(sent.events).toBe(2);
  });
});
