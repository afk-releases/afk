import { describe, expect, it, vi } from "vitest";

/**
 * A session's screens list (AFK-613), and a click op driver's (AFK-10221):
 * only the run's approver reads a driver's while its run is live, as only
 * they open its frames.
 */

vi.mock("@/lib/click-op-driver", () => ({
  screenRefusal: async (sessionId: string, personId: string | null) => (sessionId === "s-driver" && personId !== "p-jo" ? "Only Jo Park, who approved this run, may watch its screen while it runs" : null),
}));
vi.mock("@/lib/screens", () => ({ listScreens: async () => [{ id: "browser", kind: "browser", pages: [] }] }));

const read = async (session: string, person: string | null) => {
  const { GET } = await import("./route");
  return await GET(new Request(`http://board.test/api/sessions/${session}/screens`, { headers: person ? { "x-afk-person": `person:${person}` } : {} }), { params: Promise.resolve({ id: session }) });
};

describe("GET /api/sessions/[id]/screens", () => {
  it("lists a driver's screens to its run's approver alone (criterion 4)", async () => {
    expect((await read("s-driver", "p-jo")).status).toBe(200);
    for (const who of ["p-sam", null]) {
      const res = await read("s-driver", who);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "Only Jo Park, who approved this run, may watch its screen while it runs" });
    }
  });

  it("lists any other session's screens as before", async () => {
    const res = await read("s-other", "p-sam");
    expect(res.status).toBe(200);
    expect((await res.json()).screens).toHaveLength(1);
  });
});
