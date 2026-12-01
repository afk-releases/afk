import { hostname } from "node:os";
import { describe, expect, it } from "vitest";
import { agentPodOf } from "./agent.mts";
import { pooledAgent } from "./pooled-cell.fixture.ts";

const STARTED = Date.parse("2026-11-05T16:15:40.000Z");

describe("the agent reads its own pod for the hub's restart alert (AFK-5351)", () => {
  it("reads its container's restarts, the instance before's end and its memory limit", () => {
    // Dev Squad's agent pod as kubectl read it on 5 Nov 2026.
    const pod = {
      metadata: { name: "afk-cell-agent-7c9f-x2" },
      spec: { containers: [{ name: "agent", resources: { limits: { memory: "1Gi" } } }] },
      status: {
        containerStatuses: [
          { name: "agent", restartCount: 4, lastState: { terminated: { reason: "OOMKilled", exitCode: 137, startedAt: "2026-11-05T16:14:02Z", finishedAt: "2026-11-05T16:15:21Z" } } },
        ],
      },
    };
    expect(agentPodOf(pod, "afk-cell-agent-7c9f-x2", STARTED)).toEqual({
      pod: "afk-cell-agent-7c9f-x2",
      startedAt: "2026-11-05T16:15:40.000Z",
      restarts: 4,
      lastEnd: { reason: "OOMKilled", exitCode: 137, startedAt: "2026-11-05T16:14:02Z", finishedAt: "2026-11-05T16:15:21Z" },
      limitBytes: 2 ** 30,
    });
    // A fresh pod: never restarted, no end before, no limit set.
    expect(agentPodOf({ spec: { containers: [{ name: "agent" }] }, status: { containerStatuses: [{ name: "agent", restartCount: 0, lastState: {} }] } }, "p", STARTED)).toMatchObject({ restarts: 0, lastEnd: null, limitBytes: null });
  });

  it("says its hello's pod from its own name, and only its name and start where it can't read it", async () => {
    const agent = pooledAgent();
    const asked: string[] = [];
    const get = agent.kube.get.bind(agent.kube);
    agent.kube.get = async (p) => {
      asked.push(p);
      return get(p);
    };
    expect(await agent.ownPod()).toEqual({ pod: hostname(), startedAt: new Date(agent.startedAt).toISOString(), restarts: null, lastEnd: null, limitBytes: null });
    expect(asked).toContain(`/api/v1/namespaces/${agent.cfg.namespace}/pods/${encodeURIComponent(hostname())}`);
    agent.kube.get = async () => ({ spec: { containers: [{ name: "agent" }] }, status: { containerStatuses: [{ name: "agent", restartCount: 2 }] } });
    expect((await agent.ownPod()).restarts).toBe(2);
  });
});
