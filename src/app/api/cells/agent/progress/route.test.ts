import { describe, expect, it, vi } from "vitest";

// The agent's token, stood in for: every request is the asked cell's but where it names another.
vi.mock("@/lib/cells/http", async (actual) => ({
  ...((await actual()) as Record<string, unknown>),
  agentCell: async (req: Request) => ({ cellId: req.headers.get("x-cell") ?? "cell-asked" }),
}));

const { POST } = await import("./route");
const { askCell, checkInCell } = await import("@/lib/cells/coordinator");
const { mailbox } = await import("@/lib/dial-out/mailbox");
const { OUTPUT_TAIL } = await import("@/lib/check-place/shared");
const { podRoomProgress } = await import("../../../../../../cell-agent/agent.mts");

const post = (b: unknown, cell?: string) =>
  POST(new Request("http://x/api/cells/agent/progress", { method: "POST", body: JSON.stringify(b), headers: { "content-type": "application/json", ...(cell ? { "x-cell": cell } : {}) } }));

/** AFK-2288: a running check's output, as a cell's agent says it. */
describe("a task's progress from a cell's agent", () => {
  it("is read through its table, from the asked cell only, its output held to twice the tail kept", async () => {
    const said: Record<string, unknown>[] = [];
    void askCell("cell-asked", { action: "images", args: {} as never }, 5_000, (r) => said.push(r)).catch(() => {});
    const [cmd] = await mailbox<{ taskId: string }>("cells", { couldNot: "", timedOut: () => "" }).poll("cell-asked", 0);
    const taskId = cmd.taskId;

    expect((await post({ output: "x" })).status).toBe(400);
    expect((await post({ taskId })).status).toBe(400);
    expect((await post({ taskId, output: "theirs" }, "cell-other")).status).toBe(403);
    expect((await post({ taskId, output: "so far", extra: "dropped" })).status).toBe(200);
    expect((await post({ taskId, output: "x".repeat(OUTPUT_TAIL * 3) })).status).toBe(200);
    expect(said).toEqual([{ output: "so far" }, { output: "x".repeat(OUTPUT_TAIL * 2) }]);
  });

  it("carries where a check's pod stands, as the agent's own body says it, to the task's listener (AFK-4435)", async () => {
    // Asked as a check's pod is asked, so its place reaches what the hub's check place hears it by (`checkInCell`'s onPod).
    const said: Record<string, unknown>[] = [];
    const args = { clientId: "c1", name: "afk-check-0a1b2c3d", memoryBytes: 512 * 1024 ** 2, cpuMillis: null, setupMemoryBytes: 512 * 1024 ** 2, setupCpuMillis: null, services: [] } as never;
    void checkInCell("cell-asked", args, 5_000, (output) => said.push({ output }), (pod) => said.push({ pod })).catch(() => {});
    // It reads the cell's checks pool before it asks (AFK-5819), so the task is queued a tick later.
    let taskId = "";
    await vi.waitFor(async () => {
      const [cmd] = await mailbox<{ taskId: string }>("cells", { couldNot: "", timedOut: () => "" }).poll("cell-asked", 0);
      expect(cmd).toBeDefined();
      taskId = cmd.taskId;
    });
    for (const room of ["placed", "node", "room", "cell"] as const) expect((await post(podRoomProgress(taskId, room))).status).toBe(200);
    // A place the hub doesn't know is dropped, so a body with nothing else it reads is refused, as one with neither field is.
    expect((await post({ taskId, pod: "elsewhere" })).status).toBe(400);
    expect((await post({ taskId })).status).toBe(400);
    expect((await post({ taskId, pod: "elsewhere", output: "so far" })).status).toBe(200);
    expect(said).toEqual([{ pod: "placed" }, { pod: "node" }, { pod: "room" }, { pod: "cell" }, { output: "so far" }]);
  });

  it("carries what a placed check pod prepares, and drops a step it doesn't know (AFK-5810)", async () => {
    const said: unknown[] = [];
    const args = { clientId: "c1", name: "afk-check-5810aaaa", memoryBytes: 512 * 1024 ** 2, cpuMillis: null, setupMemoryBytes: 512 * 1024 ** 2, setupCpuMillis: null, services: [] } as never;
    void checkInCell("cell-asked", args, 5_000, undefined, (pod, prep) => said.push([pod, prep])).catch(() => {});
    let taskId = "";
    await vi.waitFor(async () => {
      const [cmd] = await mailbox<{ taskId: string }>("cells", { couldNot: "", timedOut: () => "" }).poll("cell-asked", 0);
      expect(cmd).toBeDefined();
      taskId = cmd.taskId;
    });
    expect((await post(podRoomProgress(taskId, "placed", { step: "keep", pulling: true }))).status).toBe(200);
    expect((await post({ taskId, pod: "placed", step: "elsewhere", pulling: true })).status).toBe(200);
    expect((await post(podRoomProgress(taskId, "placed", { step: "setup", pulling: false }))).status).toBe(200);
    expect(said).toEqual([
      ["placed", { step: "keep", pulling: true }],
      ["placed", undefined],
      ["placed", { step: "setup", pulling: false }],
    ]);
  });
});
