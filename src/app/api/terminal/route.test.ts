import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * POST /api/terminal on a hub (AFK-4624): with `background: true` it answers
 * 202 at once and the open goes on in `shells.ts`; without it, it waits and
 * answers `{ shell }`, as a page from before the change still asks. The
 * shells themselves are `shells.test.ts`'s.
 */

const { openTerminal, startTerminal, warmTerminal, ownTerminals, closeTerminal, placeTerminal, sessionRead } = vi.hoisted(() => ({
  openTerminal: vi.fn(),
  startTerminal: vi.fn(),
  warmTerminal: vi.fn(),
  ownTerminals: vi.fn(),
  closeTerminal: vi.fn(),
  placeTerminal: vi.fn(),
  sessionRead: vi.fn(async (): Promise<unknown> => null),
}));
vi.mock("@/lib/shell-pods/shells", () => ({ openTerminal, startTerminal, warmTerminal, ownTerminals, closeTerminal, placeTerminal }));
vi.mock("@/lib/store/bound/products", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/store/bound/products")>()),
  getProduct: async (id: string) =>
    id === "p1" ? { id: "p1", name: "Fixture", slug: "fixture", repos: [{ name: "app" }, { name: "web" }] } : null,
  getTodo: async () => null,
}));
vi.mock("@/lib/store/bound/sessions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/store/bound/sessions")>()),
  getSession: sessionRead,
}));

const { GET, POST } = await import("./route");
const { DELETE } = await import("./[id]/route");
const { resetSessionShells, SESSION_SHELL_WAIT_MS, setSessionShellDeps } = await import("@/lib/session-shells");
const { mayWrite, writeNeed } = await import("@/lib/write-gate");
const { PERSON_HEADER } = await import("@/lib/sign-in");

const post = (body: unknown) =>
  POST(
    new Request("http://x/api/terminal", {
      method: "POST",
      headers: { "content-type": "application/json", [PERSON_HEADER]: "person:p-1" },
      body: JSON.stringify(body),
    }),
  );

beforeEach(() => {
  process.env.AFK_HUB = "1";
  process.env.AFK_SHELL_IMAGE = "zot/afk/shell@sha256:0";
  openTerminal.mockReset();
  startTerminal.mockReset();
  warmTerminal.mockReset();
});
afterEach(() => {
  delete process.env.AFK_HUB;
  delete process.env.AFK_SHELL_IMAGE;
});

describe("POST /api/terminal on a hub", () => {
  it("answers 202 with the open at once for a client that asks, by the card's request id", async () => {
    startTerminal.mockImplementation((_p, _w, _r, id: string) => ({ id, startedAt: "t", step: null, failed: null, shellId: null }));
    const res = await post({ productId: "p1", repo: "app", place: "az login", requestId: "req-1", background: true });
    expect(res.status).toBe(202);
    expect((await res.json()).open).toMatchObject({ id: "req-1" });
    expect(openTerminal).not.toHaveBeenCalled();
    const [person, where, req, id] = startTerminal.mock.calls[0];
    expect(person).toBe("p-1");
    expect(where).toEqual({ kind: "product", slug: "fixture", repos: ["app"], repo: "app", pinning: ["app", "web"], record: expect.any(Function) });
    expect(req).toMatchObject({ place: "az login", requestId: "req-1" });
    expect(id).toBe("req-1");
  });

  it("reads a git of record only for a held repo with a remote (AFK-9150)", async () => {
    startTerminal.mockImplementation((_p, _w, _r, id: string) => ({ id, startedAt: "t", step: null, failed: null, shellId: null }));
    await post({ productId: "p1", repo: "app", background: true });
    const where = startTerminal.mock.calls[0][1] as { record: (repo: string) => Promise<string | null> };
    expect(await where.record("app")).toBeNull();
    expect(await where.record("gone")).toBeNull();
  });

  it("takes the drawer's own id for a tab it opens", async () => {
    startTerminal.mockImplementation((_p, _w, _r, id: string) => ({ id }));
    const res = await post({ productId: "p1", openId: "tab-7", background: true });
    expect((await res.json()).open.id).toBe("tab-7");
  });

  it("still checks what it was sent before answering", async () => {
    expect((await post({ productId: "p1", repo: "nope", background: true })).status).toBe(400);
    expect((await post({ place: "a\nb", background: true })).status).toBe(400);
    expect(startTerminal).not.toHaveBeenCalled();
  });

  it("waits and answers { shell } without the flag, as a page from before asks", async () => {
    openTerminal.mockResolvedValue({ id: "sh-1" });
    const res = await post({ productId: "p1", requestId: "req-1" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ shell: { id: "sh-1" } });
    expect(startTerminal).not.toHaveBeenCalled();
  });

  it("warms the person's own terminal for a card's place, answering at once with no shell and nothing placed (AFK-4625)", async () => {
    const res = await post({ productId: "p1", repo: "web", warm: true });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ warming: true });
    expect(warmTerminal).toHaveBeenCalledWith("p-1", { kind: "product", slug: "fixture", repos: ["web"], repo: "web", pinning: ["app", "web"], record: expect.any(Function) });
    expect(startTerminal).not.toHaveBeenCalled();
    expect(openTerminal).not.toHaveBeenCalled();
  });

  it("warms every repo of a product a card names no repo of", async () => {
    await post({ productId: "p1", warm: true });
    expect(warmTerminal).toHaveBeenCalledWith("p-1", { kind: "product", slug: "fixture", repos: ["app", "web"], repo: null, pinning: ["app", "web"], record: expect.any(Function) });
  });

  it("checks a warm-up's place as an open's, and never warms a session's pod", async () => {
    expect((await post({ productId: "p1", repo: "nope", warm: true })).status).toBe(400);
    expect((await post({ sessionId: "s-1", warm: true })).status).toBe(400);
    expect(warmTerminal).not.toHaveBeenCalled();
  });
});

/** The door's cut on a person's request, rule 2.33. */
const DOOR_CUT_MS = 15_000;

describe("POST /api/terminal into an open terminal (AFK-6420)", () => {
  const open = { id: "sh-1", at: "p1/app", exited: null };
  beforeEach(() => {
    ownTerminals.mockReset();
    placeTerminal.mockReset();
    ownTerminals.mockResolvedValue({ shells: [open], cloud: { state: "ready", idleClosedAt: null }, opens: [] });
  });
  const card = { productId: "p1", repo: "app", place: "gh auth login", requestId: "req-1", placedBy: "FIX-1", note: "for FIX-1" };

  it("stamps a terminal it opens at a product with the card's place", async () => {
    startTerminal.mockImplementation((_p, _w, _r, id: string) => ({ id, startedAt: "t", step: null, failed: null, shellId: null }));
    await post({ productId: "p1", repo: "app", background: true });
    await post({ productId: "p1", background: true });
    expect(startTerminal.mock.calls.map((c) => c[2].at)).toEqual(["p1/app", "p1/"]);
  });

  it("places into it and answers the shell, opening none", async () => {
    placeTerminal.mockResolvedValue({ placed: true, shell: { ...open, placedFor: ["req-1"] } });
    const res = await post({ ...card, into: "sh-1" });
    expect(res.status).toBe(200);
    expect((await res.json()).shell).toMatchObject({ id: "sh-1" });
    expect(placeTerminal).toHaveBeenCalledWith("p-1", "sh-1", { text: "gh auth login", cursor: null, requestId: "req-1", placedBy: "FIX-1", note: "for FIX-1", again: false }, expect.any(Number));
    expect(startTerminal).not.toHaveBeenCalled();
    expect(openTerminal).not.toHaveBeenCalled();
  });

  it("answers 409 busy where the pod finds it isn't free", async () => {
    placeTerminal.mockResolvedValue({ placed: false, why: "busy" });
    const res = await post({ ...card, into: "sh-1", again: true });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ busy: true });
    expect(placeTerminal.mock.calls[0][2].again).toBe(true);
  });

  it.each([
    ["isn't listed", "sh-9", { productId: "p1", repo: "app" }],
    ["opened at another place", "sh-1", { productId: "p1", repo: "web" }],
  ])("answers 409 gone, placing nothing, where the terminal %s", async (_why, into, where) => {
    const res = await post({ ...card, ...where, into });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ gone: true });
    expect(placeTerminal).not.toHaveBeenCalled();
  });

  it("refuses without the card's text, request id or product, and a newline as ever", async () => {
    expect((await post({ productId: "p1", repo: "app", into: "sh-1", requestId: "req-1" })).status).toBe(400);
    expect((await post({ productId: "p1", repo: "app", into: "sh-1", place: "ls" })).status).toBe(400);
    expect((await post({ into: "sh-1", place: "ls", requestId: "req-1" })).status).toBe(400);
    expect((await post({ ...card, into: "sh-1", place: "ls\rrm" })).status).toBe(400);
    expect(placeTerminal).not.toHaveBeenCalled();
  });

  it("never reaches a session's pod: a session's shell isn't among the person's own", async () => {
    sessionRead.mockResolvedValueOnce({ id: "s-1", altitude: "session", attachId: "", ref: "AFK-1", title: "t" });
    const res = await post({ ...card, sessionId: "s-1", into: "sh-1" });
    expect(res.status).toBe(400);
    expect(placeTerminal).not.toHaveBeenCalled();
  });
});

describe("/api/terminal inside the door's cut on a hub (AFK-5442)", () => {
  /** A cell session's runner whose answer to a shell, and whose pipe, are each held as the test says. */
  function runner(openShell: () => Promise<{ error?: string }>) {
    setSessionShellDeps({ link: async () => ({ openShell }) });
  }
  const live = { id: "s-9", ref: "AFK-9", title: "a Do", altitude: "product", attachId: "p1" };

  beforeEach(() => {
    sessionRead.mockReset();
    sessionRead.mockResolvedValue(live);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
    setSessionShellDeps(null);
    resetSessionShells();
  });

  /** When the request answers, in ms of fake time from its arrival, stepping 100 ms; it must answer before the cut. */
  async function answeredAt(res: Promise<Response>): Promise<{ ms: number; res: Response }> {
    let done: Response | null = null;
    void res.then((r) => (done = r));
    const began = Date.now();
    while (!done && Date.now() - began < DOOR_CUT_MS) await vi.advanceTimersByTimeAsync(100);
    expect(done, "it was still waiting at the door's cut").not.toBeNull();
    return { ms: Date.now() - began, res: done! };
  }

  it("refuses a shell in a session's pod in words while its runner never answers", async () => {
    runner(() => new Promise(() => {}));
    const { ms, res } = await answeredAt(post({ sessionId: "s-9" }));
    expect(SESSION_SHELL_WAIT_MS).toBeLessThan(DOOR_CUT_MS);
    expect(ms).toBe(SESSION_SHELL_WAIT_MS);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "AFK-9's pod did not open a terminal in time" });
  });

  it("refuses at the same one deadline where the runner answers late and the pipe never comes", async () => {
    runner(() => new Promise((resolve) => setTimeout(() => resolve({}), 9_000)));
    const { ms, res } = await answeredAt(post({ sessionId: "s-9" }));
    expect(ms).toBe(SESSION_SHELL_WAIT_MS);
    expect(res.status).toBe(409);
  });

  it("counts the store's reads against that deadline, taken as the request arrives", async () => {
    sessionRead.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(live), 2_000)));
    runner(async () => ({}));
    const { ms, res } = await answeredAt(post({ sessionId: "s-9" }));
    expect(ms).toBe(SESSION_SHELL_WAIT_MS);
    expect(res.status).toBe(409);
  });

  it("says the runner's refusal as soon as it comes", async () => {
    runner(async () => ({ error: "its runner is not a pod's" }));
    const { ms, res } = await answeredAt(post({ sessionId: "s-9" }));
    expect(ms).toBeLessThan(1_000);
    expect(await res.json()).toEqual({ error: "AFK-9's pod would not open a terminal: its runner is not a pod's" });
  });

  it("answers a list 503 in the words of a pod that didn't answer, from the list's arrival", async () => {
    ownTerminals.mockRejectedValue(new Error("no answer came from your terminals within 8 s"));
    const req = new Request("http://x/api/terminal", { headers: { [PERSON_HEADER]: "person:p-1" } });
    const res = await GET(req);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "no answer came from your terminals within 8 s" });
  });

  it("answers a close 503 in words where the pod didn't answer it", async () => {
    closeTerminal.mockRejectedValue(new Error("no answer came from your terminals within 8 s"));
    const res = await DELETE(new Request("http://x/api/terminal/sh-1", { method: "DELETE", headers: { [PERSON_HEADER]: "person:p-1" } }), {
      params: Promise.resolve({ id: "sh-1" }),
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "no answer came from your terminals within 8 s" });
  });
});

describe("/api/terminal off a hub (AFK-2282)", () => {
  it("answers 409 to a list, an open, a warm-up and a close, since a terminal is a hub's shell pods", async () => {
    delete process.env.AFK_HUB;
    const refused = { error: "a terminal needs a hub" };
    for (const res of [
      await GET(new Request("http://x/api/terminal")),
      await post({ productId: "p1" }),
      await post({ productId: "p1", warm: true }),
      await DELETE(new Request("http://x/api/terminal/sh-1", { method: "DELETE" }), { params: Promise.resolve({ id: "sh-1" }) }),
    ]) {
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual(refused);
    }
    expect(warmTerminal).not.toHaveBeenCalled();
    expect(openTerminal).not.toHaveBeenCalled();
  });
});

describe("who may warm a terminal (AFK-4625)", () => {
  it("is who may open one: an Admin at All clients, by POST's own gate, with no route of its own", () => {
    expect(writeNeed("POST", "/api/terminal")).toBe("adminAll");
    const product = { kind: "product", id: "p1" } as const;
    expect(mayWrite({ all: "admin", clients: {}, products: {} }, "POST", "/api/terminal", product)).toBe(true);
    expect(mayWrite({ all: null, clients: {}, products: { p1: "admin" } }, "POST", "/api/terminal", product)).toBe(false);
    expect(mayWrite({ all: "member", clients: {}, products: {} }, "POST", "/api/terminal", product)).toBe(false);
  });
});
