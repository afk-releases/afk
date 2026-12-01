import { afterEach, describe, expect, it, vi } from "vitest";
import { liveSessions } from "@/lib/live-sessions";
import { PROOF_SESSION_ITEM_REFUSAL } from "@/lib/approvals";
import { DELIVERY_TOOL, OPS_POLICY_TOOL } from "@/lib/transcript";
import { POST } from "./route";

/*
 * AFK-11839: a live card on a session's transcript, pressed as Proof session
 * by a proof's steps. The route reads the card the session holds, never the
 * request, and lets a fixture repo's Pull requests item alone through to
 * the vote, which checks its product and repo (approvals-proof-session.test.ts).
 */

afterEach(() => {
  vi.restoreAllMocks();
});

/** A live session holding `pending` on its card, recording what each press resolves with. */
function holding(pending: { toolName: string; input: Record<string, unknown> }) {
  const resolved: unknown[][] = [];
  const live = {
    pendingPermission: { requestId: "r1", ...pending },
    resolvePermission: async (...args: unknown[]) => {
      resolved.push(args);
      return true;
    },
  };
  vi.spyOn(liveSessions, "get").mockReturnValue(live as never);
  return resolved;
}

const press = (headers: Record<string, string>) =>
  POST(new Request("http://x/api/sessions/s1/permission", { method: "POST", body: JSON.stringify({ requestId: "r1", allow: true }), headers }), {
    params: Promise.resolve({ id: "s1" }),
  });

const PROOF = { "x-afk-person": "person:p-proof", "x-afk-pressed-by": "AFK-9601" };

describe("POST /api/sessions/[id]/permission, as Proof session (AFK-11839)", () => {
  it("passes a Pull requests item through to the vote, with the pressing session's ref", async () => {
    const resolved = holding({ toolName: DELIVERY_TOOL, input: { kind: "pull-requests", action: "set", repo: "prs" } });
    expect((await press(PROOF)).status).toBe(200);
    expect(resolved).toEqual([["r1", true, undefined, undefined, "person:p-proof", "AFK-9601"]]);
  });

  it("refuses every other card before anything is resolved", async () => {
    for (const pending of [
      { toolName: DELIVERY_TOOL, input: { kind: "delivery", target: "stg" } },
      { toolName: DELIVERY_TOOL, input: { kind: "push-branch", repo: "prs" } },
      { toolName: OPS_POLICY_TOOL, input: { action: "edit" } },
      { toolName: "Bash", input: { command: "ls" } },
    ]) {
      const resolved = holding(pending);
      const res = await press(PROOF);
      expect([pending.toolName, res.status, (await res.json()).error]).toEqual([pending.toolName, 403, PROOF_SESSION_ITEM_REFUSAL]);
      expect(resolved).toEqual([]);
    }
  });

  it("refuses a press on a card the session no longer holds", async () => {
    const resolved = holding({ toolName: DELIVERY_TOOL, input: { kind: "pull-requests", repo: "prs" } });
    const res = await POST(new Request("http://x/api/sessions/s1/permission", { method: "POST", body: JSON.stringify({ requestId: "r2", allow: true }), headers: PROOF }), {
      params: Promise.resolve({ id: "s1" }),
    });
    expect(res.status).toBe(403);
    expect(resolved).toEqual([]);
  });

  it("leaves a person's press as it was", async () => {
    const resolved = holding({ toolName: "Bash", input: { command: "ls" } });
    vi.spyOn(await import("@/lib/approvals"), "recordPermission").mockResolvedValue();
    expect((await press({ "x-afk-person": "person:p-jo" })).status).toBe(200);
    expect(resolved).toEqual([["r1", true, undefined, undefined, "person:p-jo", undefined]]);
  });
});
