import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Take control and Hand back (AFK-613), on a click op driver (AFK-10221):
 * control is the run's approver's alone, given only once the driver's
 * runner holds its browser answers back, and the mark follows the run again
 * after.
 */

const said: string[] = [];
let withholds = true;
vi.mock("@/lib/click-op-driver", () => ({
  controlRefusal: async (sessionId: string, person: { id: string } | null) =>
    sessionId === "s-driver" && person?.id !== "p-jo" ? "Only Jo Park, who approved this run, may take control of its screen" : null,
  withholdForControl: async (sessionId: string) => (said.push(`withhold ${sessionId}`), withholds),
  syncWithhold: async (sessionId: string) => void said.push(`sync ${sessionId}`),
}));
vi.mock("@/lib/actor", () => ({
  actorFrom: async (req: Request) => {
    const id = /^person:(.+)$/.exec(req.headers.get("x-afk-person") ?? "")?.[1];
    return id ? { id, name: id } : null;
  },
}));
vi.mock("@/lib/live-presence", () => ({ livePresence: { userJoined: async () => {} } }));
vi.mock("@/lib/live-sessions", () => ({
  liveSessions: {
    get: (id: string) =>
      id === "gone"
        ? undefined
        : {
            takeScreenControl: async () => (said.push(`take ${id}`), true),
            handScreenBack: async () => (said.push(`back ${id}`), true),
          },
  },
}));

const press = async (session: string, person: string, control: boolean) => {
  const { POST } = await import("./route");
  return await POST(
    new Request(`http://board.test/api/sessions/${session}/screens/control`, { method: "POST", headers: { "x-afk-person": `person:${person}` }, body: JSON.stringify({ control }) }),
    { params: Promise.resolve({ id: session }) },
  );
};

beforeEach(() => {
  said.length = 0;
  withholds = true;
});

describe("POST /api/sessions/[id]/screens/control on a driver", () => {
  it("refuses anyone but the run's approver, before holding anything back (criterion 4)", async () => {
    const res = await press("s-driver", "p-sam", true);
    expect(res.status).toBe(403);
    expect(said).toEqual([]);
  });

  it("gives control only once the runner holds the browser's answers back (criterion 6)", async () => {
    expect((await press("s-driver", "p-jo", true)).status).toBe(200);
    expect(said).toEqual(["withhold s-driver", "take s-driver"]);
  });

  it("gives no control where the runner can't hold them back", async () => {
    withholds = false;
    const refused = await press("s-driver", "p-jo", true);
    expect(refused.status).toBe(503);
    expect(said).toEqual(["withhold s-driver"]);
  });

  it("sets the mark as the run stands once the screen is handed back", async () => {
    expect((await press("s-driver", "p-sam", false)).status).toBe(200);
    expect(said).toEqual(["back s-driver", "sync s-driver"]);
  });
});
