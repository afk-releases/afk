import { describe, expect, it, vi } from "vitest";
import { mailbox } from "../src/lib/dial-out/mailbox.ts";
import type { CellCommand } from "../src/lib/cells/types.ts";

/**
 * The extra poll (AFK-13521): once a check answers without a pod, the agent
 * polls at once for the checks that need it, rather than a round later, and
 * never so that a task the hub handed runs twice. The hub is stood in for by
 * the hub's own mailbox, which hands a task again where a poll's list of
 * tasks held misses it (AFK-4589).
 */
const { Agent, readConfig } = await import("./agent.mts");
type Kube = import("./agent.mts").Kube;

const cfg = readConfig({
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://m.test",
  HUB_JOIN: "https://j.test",
  CELL_ZOT_HOST: "zot.fixture.test",
  CELL_CLIENT_ROLE: "r",
  CELL_CHART_VERSION: "0.2.0",
});

let boxes = 0;

/** A deferred: a promise and what settles it. */
function gate<T = void>() {
  let open!: (v: T) => void;
  const shut = new Promise<T>((r) => (open = r));
  return { shut, open };
}

/**
 * An agent over a stand-in hub: the hub's mailbox, holding a poll `holdMs`,
 * and a `check` task whose handler the test names. Each poll the hub hears is
 * counted, with how many were in flight at once.
 */
function agentWith(check: (name: string) => Promise<Record<string, unknown>>, holdMs = 5_000) {
  const peer = "cell-1";
  const box = mailbox<CellCommand>(`extra-poll-${boxes++}`, { couldNot: "the cell said it could not", timedOut: (a, ms) => `${a} timed out after ${ms} ms` });
  const hub = { polls: 0, taken: 0, inFlight: 0, most: 0, heldLists: [] as string[][], answerAt: null as null | { shut: Promise<void> } };
  const kube = { apply: async (_p: string, body: unknown) => body, get: async () => null, list: async () => [] } as unknown as Kube;
  const agent = new Agent(cfg, kube);
  agent.renewIfDue = async () => {};
  agent.helloDue = () => false;
  agent.readWebhookPathIfDue = async () => {};
  agent.idleBuildKit = async () => {};
  agent.sessionReport = (async () => null) as never;
  agent.sendPodEnds = async () => {};
  agent.releaseOrphanClaims = async () => {};
  agent.upgradeTo = async () => {};
  (agent.handlers as Record<string, unknown>).check = async (args: { name: string }) => await check(args.name);
  agent.call = (async (_origin: string, route: string, body: any) => {
    if (route === "/api/cells/agent/report") return box.answer(peer, body.taskId, body) === "taken" ? {} : Promise.reject(new Error("not taken"));
    if (route !== "/api/cells/agent/poll") throw new Error(`no such route: ${route}`);
    hub.polls++;
    hub.most = Math.max(hub.most, ++hub.inFlight);
    hub.heldLists.push([...body.tasks]);
    return await (async () => {
      box.lost(peer, new Set(body.tasks), (a) => `lost ${a}`);
      const commands = await box.poll(peer, holdMs);
      hub.taken += commands.length;
      const held = hub.answerAt;
      if (held) await held.shut;
      return { commands };
    })().finally(() => hub.inFlight--);
  }) as never;
  /** The hub asks for a check, as `runOneInCell` does: answered once the agent reports it. */
  const ask = (name: string) => box.ask<Record<string, unknown>>(peer, "check", 60_000, (taskId) => ({ type: "task", taskId, action: "check", args: { name } }) as CellCommand);
  return { agent, hub, ask };
}

describe("the agent's extra poll after a check that made no pod (AFK-13521)", () => {
  it("starts a needer the hub asks for after a reused need before the round polls again", async () => {
    const ran: string[] = [];
    const { agent, hub, ask } = agentWith(async (name) => {
      ran.push(name);
      return name === "kube-bins" ? { setup: null, check: null, error: null, reused: { from: "f".repeat(40) } } : { setup: null, check: null, error: null };
    });
    // As the hub waits on a need: the needer is asked once the need's answer arrives.
    const needer = ask("kube-bins").then(() => ask("kube"));
    await agent.round();
    await vi.waitFor(() => expect(ran).toEqual(["kube-bins", "kube"]), { timeout: 2_000 });
    await expect(needer).resolves.toMatchObject({ error: null });
    // The round polled once, and the needer came on a poll of its own.
    expect(hub.polls).toBe(2);
    expect(hub.most).toBe(1);
    await agent.ordersOf(async () => {});
  });

  it("sends none while the round's poll is out or its tasks haven't started, and one once they have", async () => {
    const need = gate();
    const ran: string[] = [];
    const { agent, hub, ask } = agentWith(async (name) => {
      ran.push(name);
      if (name === "kube-bins") {
        await need.shut;
        return { setup: null, check: null, error: null, reused: { from: "f".repeat(40) } };
      }
      return { setup: null, check: null, error: null };
    });
    const needer = ask("kube-bins").then(() => ask("kube"));
    await agent.round();
    // The next round's poll is held, and its answer's tasks are applied only after its pods' ends are sent.
    const podEnds = gate();
    agent.sendPodEnds = async () => await podEnds.shut;
    const second = agent.round();
    await vi.waitFor(() => expect(hub.inFlight).toBe(1));
    expect(agent.ordersOpen).toBe(true);
    // The need answers reused while that poll is out: no extra poll goes, and the needer wakes the round's poll.
    need.open();
    await vi.waitFor(() => expect(hub.inFlight).toBe(0));
    expect(hub.polls).toBe(2);
    expect(agent.extraPoll).toBeNull();
    expect(agent.extraWanted).toBe(true);
    // Once its tasks have started, the extra poll wanted goes, listing the needer as held.
    podEnds.open();
    await second;
    await needer;
    expect(hub.polls).toBe(3);
    expect(hub.heldLists[2]).toHaveLength(1);
    expect(hub.most).toBe(1);
    expect(ran).toEqual(["kube-bins", "kube"]);
    await agent.ordersOf(async () => {});
  });

  it("runs a task handed into an extra poll's answer that the round ended exactly once", async () => {
    const ran: string[] = [];
    const { agent, hub, ask } = agentWith(async (name) => {
      ran.push(name);
      return { setup: null, check: null, error: null };
    });
    // The extra poll is held, and the hub's answer to it is held on its way.
    const onItsWay = gate();
    hub.answerAt = { shut: onItsWay.shut };
    agent.pollAgain();
    const extra = agent.extraPoll!;
    expect(extra).not.toBeNull();
    const answered = ask("kube");
    await vi.waitFor(() => expect(hub.taken).toBe(1));
    expect(hub.polls).toBe(1);
    // The round ends the extra poll before its own, whose list misses the task, so the hub hands it again there.
    hub.answerAt = null;
    await agent.round();
    await expect(answered).resolves.toMatchObject({ error: null });
    expect(hub.polls).toBe(2);
    // The ended poll's answer reaches the agent after all, carrying the task too, and starts nothing.
    onItsWay.open();
    await extra.done;
    expect(ran).toEqual(["kube"]);
    expect(agent.extraPoll).toBeNull();
  });

  it("sends one wanted while a round's poll was out once that poll fails, and none while the agent is being replaced", async () => {
    const { agent, hub } = agentWith(async () => ({}), 0);
    const failing = gate();
    const real = agent.call;
    agent.call = (async () => {
      await failing.shut;
      throw new Error("the hub did not answer");
    }) as never;
    const round = agent.round();
    await vi.waitFor(() => expect(agent.ordersOpen).toBe(true));
    agent.pollAgain();
    expect(agent.extraWanted).toBe(true);
    agent.call = real;
    failing.open();
    await expect(round).rejects.toThrow("the hub did not answer");
    expect(agent.ordersOpen).toBe(false);
    expect(agent.extraWanted).toBe(false);
    await agent.extraPoll?.done;
    expect(hub.polls).toBe(1);
    agent.replacing = Date.now();
    agent.pollAgain();
    expect(agent.extraPoll).toBeNull();
    expect(hub.polls).toBe(1);
  });

  it("sends one at a time, and starts nothing its answer brings once the agent is being replaced", async () => {
    const ran: string[] = [];
    const { agent, hub, ask } = agentWith(async (name) => {
      ran.push(name);
      return {};
    });
    agent.pollAgain();
    agent.pollAgain();
    expect(hub.polls).toBe(1);
    agent.replacing = Date.now();
    void ask("kube").catch(() => {});
    await agent.extraPoll?.done;
    expect(hub.taken).toBe(1);
    expect(ran).toEqual([]);
  });

  it("sends one after a reused need where reconciling the round's orders throws, before the chart they name is taken", async () => {
    const ran: string[] = [];
    const { agent, hub, ask } = agentWith(async (name) => {
      ran.push(name);
      return name === "kube-bins" ? { setup: null, check: null, error: null, reused: { from: "f".repeat(40) } } : {};
    });
    agent.reconcile = (async () => Promise.reject(new Error("namespaces is forbidden"))) as never;
    const upgrade = gate();
    agent.upgradeTo = async () => await upgrade.shut;
    agent.call = ((real) =>
      (async (...a: any[]) => {
        const r = await (real as any)(...a);
        return a[1] === "/api/cells/agent/poll" && hub.polls === 1 ? { ...r, clients: [], chart: null } : r;
      }) as never)(agent.call);
    const needer = ask("kube-bins").then(() => ask("kube"));
    const round = agent.round();
    await needer;
    expect(ran).toEqual(["kube-bins", "kube"]);
    expect(hub.polls).toBe(2);
    upgrade.open();
    await expect(round).rejects.toThrow("namespaces is forbidden");
  });

  it("ends an extra poll that fails, saying why, so another can go", async () => {
    const { agent } = agentWith(async () => ({}));
    const said = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    agent.call = (async () => Promise.reject(new Error("the hub did not answer"))) as never;
    agent.pollAgain();
    await agent.extraPoll!.done;
    expect(agent.extraPoll).toBeNull();
    // One the round ended fails unsaid: it was let go.
    const failing = gate();
    agent.call = (async () => {
      await failing.shut;
      throw new Error("the hub did not answer");
    }) as never;
    agent.pollAgain();
    const ended = agent.extraPoll!;
    await agent.ordersOf(async () => {});
    failing.open();
    await ended.done;
    const lines = said.mock.calls.map((c) => String(c[0]));
    said.mockRestore();
    expect(lines).toEqual(["[cell-agent] its extra poll: the hub did not answer\n"]);
  });

  it("takes an empty answer to an extra poll as no tasks", async () => {
    const { agent } = agentWith(async () => ({}));
    agent.call = (async () => null) as never;
    agent.pollAgain();
    await expect(agent.extraPoll!.done).resolves.toBeUndefined();
    expect(agent.extraPoll).toBeNull();
  });

  it("keeps the extra poll sent after one the round ended, once the ended one settles", async () => {
    const { agent, hub } = agentWith(async () => ({}));
    agent.pollAgain();
    const ended = agent.extraPoll!;
    await agent.ordersOf(async () => {});
    agent.tasksStarted();
    agent.pollAgain();
    const next = agent.extraPoll;
    expect(next).not.toBeNull();
    // The hub ends the older poll as the newer one arrives, handing it nothing.
    await ended.done;
    expect(hub.polls).toBe(2);
    expect(agent.extraPoll).toBe(next);
    await agent.ordersOf(async () => {});
  });
});
