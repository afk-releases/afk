import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * /api/terminal on a hub with no image for terminals (AFK-8592, ADR 0083):
 * the server has no `AFK_SHELL_IMAGE`, so the chart made no namespace or Role
 * for shell pods, and nothing here may ask the cluster about the person's
 * own. The real `shell-pods` code runs, on a cluster's API that records every
 * call, and a session's pod's shells stand in for AFK-964's.
 */

const { calls, sessionShell, closeSessionShell, execInPod } = vi.hoisted(() => ({
  calls: [] as string[],
  sessionShell: {
    id: "ss-1",
    label: "AFK-9",
    note: "the session's pod: it can read what you type",
    cwd: "session:s-9",
    createdAt: "2026-11-21T10:00:00.000Z",
    exited: null,
    viewers: 0,
    requestId: null,
    placed: null,
    placing: false,
  },
  closeSessionShell: vi.fn(async () => true),
  execInPod: vi.fn(async () => {
    throw new Error("no exec into a shell pod");
  }),
}));
vi.mock("@/lib/session-shells", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/session-shells")>()),
  sessionShells: (personId: string) => (personId === "p-1" ? [sessionShell] : []),
  isSessionShell: (_personId: string, id: string) => id === sessionShell.id,
  closeSessionShell,
}));
vi.mock("@/lib/shell-pods/exec", () => ({ execInPod }));
vi.mock("@/lib/store/bound/products", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/store/bound/products")>()),
  getProduct: async (id: string) => {
    calls.push(`getProduct ${id}`);
    return id === "p1" ? { id: "p1", name: "Fixture", slug: "fixture", repos: [{ name: "app" }] } : null;
  },
}));

const { GET, POST, NO_OWN_TERMINAL } = await import("./route");
const { DELETE } = await import("./[id]/route");
const { setKubeForTests } = await import("@/lib/cells/kube");
const { PERSON_HEADER } = await import("@/lib/sign-in");

const asPerson = { [PERSON_HEADER]: "person:p-1" };
const post = (body: unknown) =>
  POST(new Request("http://x/api/terminal", { method: "POST", headers: { "content-type": "application/json", ...asPerson }, body: JSON.stringify(body) }));
const del = (id: string) =>
  DELETE(new Request(`http://x/api/terminal/${id}`, { method: "DELETE", headers: asPerson }), { params: Promise.resolve({ id }) });

beforeEach(() => {
  process.env.AFK_HUB = "1";
  delete process.env.AFK_SHELL_IMAGE;
  calls.length = 0;
  execInPod.mockClear();
  closeSessionShell.mockClear();
  const record = (verb: string) => async (path: string) => {
    calls.push(`${verb} ${path}`);
    throw new Error("403 forbidden");
  };
  setKubeForTests({ get: record("get"), create: record("create"), remove: record("remove") });
});
afterEach(() => {
  delete process.env.AFK_HUB;
  setKubeForTests(null);
});

/** Nothing reached the cluster: no read, no write and no exec. */
function noClusterCall() {
  expect(calls.filter((c) => !c.startsWith("getProduct"))).toEqual([]);
  expect(execInPod).not.toHaveBeenCalled();
}

describe("GET /api/terminal on a hub with no image for terminals", () => {
  it("answers the person's shells in sessions' pods, that this is a hub, and that they have no terminal of their own, asking the cluster nothing", async () => {
    const res = await GET(new Request("http://x/api/terminal", { headers: asPerson }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ shells: [sessionShell], hub: true, ownTerminal: false, opens: [] });
    expect(body).not.toHaveProperty("cloud");
    noClusterCall();
  });
});

describe("POST /api/terminal for the person's own terminal on such a hub", () => {
  it.each([
    ["home", {}],
    ["at a product, in the background", { productId: "p1", background: true, openId: "tab-1" }],
    ["at a repo, waiting for the shell", { productId: "p1", repo: "app" }],
    ["warmed for a Command", { productId: "p1", repo: "app", warm: true }],
    ["into an open terminal", { productId: "p1", repo: "app", into: "sh-1", place: "ls", requestId: "req-1" }],
  ])("answers 409 in words at once %s, asking the cluster nothing", async (_how, body) => {
    const res = await post(body);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: NO_OWN_TERMINAL });
    expect(NO_OWN_TERMINAL).toBe("This hub has no terminal of yours.");
    noClusterCall();
    expect(calls).toEqual([]);
  });

  it("still refuses a newline before anything else", async () => {
    expect((await post({ place: "a\nb" })).status).toBe(400);
  });
});

describe("DELETE /api/terminal/<id> on such a hub", () => {
  it("answers not found for an id that isn't a session's shell, asking the cluster nothing", async () => {
    const res = await del("sh-1");
    expect(res.status).toBe(404);
    noClusterCall();
    expect(closeSessionShell).not.toHaveBeenCalled();
  });

  it("closes a session's shell as on any hub", async () => {
    const res = await del("ss-1");
    expect(res.status).toBe(200);
    expect(closeSessionShell).toHaveBeenCalledWith("p-1", "ss-1");
    noClusterCall();
  });
});

describe("the same routes on a hub with an image for terminals", () => {
  it("ask the cluster for the person's pod, as before", async () => {
    process.env.AFK_SHELL_IMAGE = "zot/afk/shell@sha256:0";
    try {
      const res = await GET(new Request("http://x/api/terminal", { headers: asPerson }));
      expect(res.status).toBe(503);
      expect(calls.some((c) => c.startsWith("get ") && c.includes("/pods/shell-"))).toBe(true);
    } finally {
      delete process.env.AFK_SHELL_IMAGE;
    }
  });
});
