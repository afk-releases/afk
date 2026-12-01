import { describe, expect, it, vi } from "vitest";
import type { DeclaredToolArg } from "./domain/declared-tools";
import type { OpsPolicyReading } from "./ops-wakes-types";
import type { OpsSchedule } from "./ops-schedule-types";
import { AFK_JOB, askWait, asksOf, callerRefusal, opsManagerOnly } from "./tool-callers";

const policy = (deliveries: { target: string; jobs: string[] }[]): OpsPolicyReading => ({
  status: "accepted",
  schedule: { deliveries } as unknown as OpsSchedule,
  errors: [],
});
const arg = (type: DeclaredToolArg["type"], ask: boolean): DeclaredToolArg => ({ type, description: "x", required: false, ask, pattern: null, values: null, flag: null });

describe("who may call a declared tool (AFK-9861)", () => {
  it("leaves a step the ops manager's unless an accepted policy lets another job deliver there", () => {
    expect(opsManagerOnly("stg", { status: "unaccepted", schedule: null, errors: [] })).toBe(true);
    expect(opsManagerOnly("prd", policy([{ target: "stg", jobs: ["do"] }]))).toBe(true);
    expect(opsManagerOnly("prd", policy([{ target: "prd", jobs: ["ops_manager"] }]))).toBe(true);
    expect(opsManagerOnly("stg", policy([{ target: "stg", jobs: ["do", "ops_manager"] }]))).toBe(false);
  });

  it("narrows a step's jobs to the ops manager and afk where only the ops manager may deliver", () => {
    const prd = policy([]);
    expect(callerRefusal("t", "prd", ["do", "ops_manager"], prd, { sessionId: "s", job: "do" })).toMatch(/callable by ops_manager, and this session is do/);
    expect(callerRefusal("t", "prd", ["do", "ops_manager"], prd, { sessionId: "s", job: "ops_manager" })).toBeNull();
    expect(callerRefusal("t", "prd", ["ops_manager", AFK_JOB], prd, { sessionId: null, job: AFK_JOB })).toBeNull();
    expect(callerRefusal("t", "prd", ["do"], prd, { sessionId: "s", job: "do" })).toMatch(/callable by nobody now/);
  });

  it("lets a listed job call where the policy lets others deliver, and refuses a caller of no job", () => {
    const stg = policy([{ target: "stg", jobs: ["do"] }]);
    expect(callerRefusal("t", "stg", ["do"], stg, { sessionId: "s", job: "do" })).toBeNull();
    expect(callerRefusal("t", "stg", ["do"], stg, { sessionId: "s", job: "tech_lead" })).toMatch(/this session is tech_lead/);
    expect(callerRefusal("t", "stg", ["do"], stg, { sessionId: "s", job: null })).toMatch(/of no job/);
  });

  it("counts a boolean ask only when true, and any other ask whenever it is supplied", () => {
    const declared = { commit: arg("boolean", true), venue: arg("string", true), dry: arg("boolean", false) };
    expect(asksOf(declared, { commit: false, dry: true })).toEqual([]);
    expect(asksOf(declared, { commit: true, venue: "v" })).toEqual(["commit", "venue"]);
  });

  it("refuses an ask with no card to raise, and runs only on the user's yes", async () => {
    const card = { product: "acme", tool: "t", step: "stg", args: { commit: true }, asks: ["commit"], lines: [] };
    expect(await askWait({ ...card, asks: [] }, undefined)).toEqual({ run: { approved: true } });
    expect(await askWait(card, undefined)).toEqual({ refused: expect.stringMatching(/commit is an ask argument/) });
    expect(await askWait(card, vi.fn(async () => ({ approved: false })))).toEqual({ declined: "the user declined" });
    expect(await askWait(card, vi.fn(async () => ({ approved: false, stored: "in their Inbox" })))).toEqual({ stored: "in their Inbox", reason: "waits on the user's yes, for commit" });
    const approve = vi.fn(async () => ({ approved: true }));
    expect(await askWait(card, approve)).toEqual({ run: { approved: true } });
    expect(approve).toHaveBeenCalledWith({ kind: "call", ...card });
  });
});
