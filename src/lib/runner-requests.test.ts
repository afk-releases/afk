import { afterEach, describe, expect, it, vi } from "vitest";
import { OUTBOX_GATHER_MS, OUTBOX_WAIT_MS, ServerChannel, type Wire } from "./runner-channel";
import { HELLO_LOOK_MS, HELLO_MS, RUNNER_PROTOCOL, type RunnerHello } from "./runner-protocol";

/**
 * What a working session's runner sends its server in a minute (AFK-11118):
 * every request costs the hub's thread about the same whatever it carries,
 * so the count is what holds the runners' share of it. A runner looks every
 * HELLO_LOOK_MS, as `runner/runner.mts` does, saying hello only where one is
 * due, while its CLI writes a burst of three messages 20 ms apart every two
 * seconds. Main sent 30 hellos and 90 outbox posts in that minute.
 */

const PULLING: RunnerHello = { protocol: RUNNER_PROTOCOL, pid: 1, cliPid: 2, port: 0, seq: 0, busy: true, takes: true, received: [], pull: true, pages: [] };

/** A server that takes everything, counting each POST by its route; `refuse` answers a route 409 the next time. */
function counting() {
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
        return { status: 200, body: JSON.stringify({ acked }) };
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
