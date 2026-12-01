import { afterEach, describe, expect, it, vi } from "vitest";
import { liveSessions } from "@/lib/live-sessions";
import { GET, POST } from "./route";

/**
 * The model picker's route on a session that is not live (AFK-654): an
 * ended session can sit in the live map a moment after its process went,
 * and asking it then was a refused connection answered as a 500.
 */
afterEach(() => vi.restoreAllMocks());

const params = { params: Promise.resolve({ id: "s" }) };

describe("the model route", () => {
  it("answers 410 for a session that has ended but is still in the live map", async () => {
    const supportedModels = vi.fn(async () => {
      throw new Error("connect ECONNREFUSED");
    });
    vi.spyOn(liveSessions, "get").mockReturnValue({ status: "ended", supportedModels } as never);
    expect((await GET(new Request("http://x"), params)).status).toBe(410);
    const post = new Request("http://x", { method: "POST", body: JSON.stringify({ model: "m" }) });
    expect((await POST(post, params)).status).toBe(410);
    expect(supportedModels).not.toHaveBeenCalled();
  });

  it("refuses 409 a pick while the session starts, its error made in another bundle (AFK-10827)", async () => {
    // A built hub's live map holds sessions from another bundle, whose
    // NotRunningYet is not this route's class: only its name says what it is.
    const notRunning = Object.assign(new Error("The session is still starting: pick again once it's running."), {
      name: "NotRunningYet",
    });
    vi.spyOn(liveSessions, "get").mockReturnValue({
      status: "starting",
      setModel: async () => {
        throw notRunning;
      },
      setEffort: async () => {
        throw notRunning;
      },
    } as never);
    for (const body of [{ model: "m" }, { effort: "high" }]) {
      const res = await POST(new Request("http://x", { method: "POST", body: JSON.stringify(body) }), params);
      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe(notRunning.message);
    }
  });

  it("asks a live one", async () => {
    vi.spyOn(liveSessions, "get").mockReturnValue({
      status: "idle",
      model: "m",
      effort: null,
      supportedModels: async () => [{ value: "m" }],
    } as never);
    const res = await GET(new Request("http://x"), params);
    expect(res.status).toBe(200);
    expect((await res.json()).current).toBe("m");
  });
});
