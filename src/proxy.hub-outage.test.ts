import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hashToken } from "@/lib/sign-in";

/*
 * A hub's held runner through a store outage (AFK-2960). Session s1 is Acme's,
 * whose client is served by cell c1; its runner link is held with HELD. The
 * store is up, refusing every read, or never answering, as `store.mode` says.
 */

const HELD = "held-runner-token";
const CELL_1 = "afkcell.c1";
const CELL_2 = "afkcell.c2";

const store = vi.hoisted(() => ({ mode: "up" as "up" | "throw" | "hang", acmeCell: "c1", whileReadingClient: undefined as (() => void) | undefined, hung: 0 }));
const read = vi.hoisted(() => async <T>(value: T): Promise<T> => {
  if (store.mode === "throw") throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
  if (store.mode === "hang") {
    store.hung++;
    return new Promise<T>(() => {});
  }
  return value;
});

vi.mock("@/lib/hub", () => ({ onHub: () => true }));
vi.mock("@/lib/store/bound/clients", () => ({
  getClient: (id: string) => {
    const client = id === "c-acme" ? { id, cellId: store.acmeCell } : null;
    store.whileReadingClient?.();
    return read(client);
  },
}));
vi.mock("@/lib/store/bound/sessions", () => ({
  sessionWithRunnerToken: (hash: string) => read(hash === hashToken(HELD) ? "s1" : null),
  runnerOf: () => read(null),
}));
vi.mock("@/lib/scope-of", () => ({
  scopeOfSession: (id: string) => read(id === "s1" ? { kind: "product", id: "p-till" } : null),
  clientOfProduct: (id: string) => read(id === "p-till" ? "c-acme" : null),
  clientOfSession: (id: string) => read(id === "s1" ? "c-acme" : null),
  scopeOfThing: async () => ({ kind: "product", id: "p-till" }),
  homeOf: async () => "/",
}));
vi.mock("@/lib/cells/joining", () => ({
  cellInPool: (token: string) => read(token === CELL_1 ? "c1" : token === CELL_2 ? "c2" : null),
}));
vi.mock("@/lib/research/tokens", () => ({ researchParent: () => null, researchWithToken: () => null }));

const { proxy } = await import("./proxy");
const { forgetSessionCells } = await import("@/lib/cells/runner-in-cell");

const passed = (res: Response) => res.headers.get("x-middleware-next") === "1";
/** Links this server holds, by session, as `runner-link.ts` keeps them. */
const links = ((globalThis as unknown as { __afkRunnerLinks?: Map<string, { token: string }> }).__afkRunnerLinks ??= new Map());

function hello(session: string, token: string, cell: string | null, what = "hello") {
  const headers: Record<string, string> = { host: "afk.dev-squad.test", "x-afk-door": "machines", authorization: `Bearer ${token}`, "user-agent": "node" };
  if (cell) headers["x-afk-cell"] = cell;
  return proxy(new NextRequest(`https://afk.dev-squad.test/api/runner/${session}/${what}`, { method: "POST", body: "{}", headers }));
}

/**
 * No 200: refused, thrown on the store, or held on a store read that hangs.
 * proxy.ts and cells/runner-in-cell.ts set no timer on this path, so a
 * request held on a hung read never goes on to a 200: once this request has
 * opened one, it is hung for good (AFK-3620). Reads earlier requests left
 * hanging stay open for the rest of the file, so only those opened since
 * this request was made count.
 */
async function noTwoHundred(request: () => Promise<Response>) {
  const before = store.hung;
  let answered = false;
  const pending = request().then(
    (res) => (passed(res) ? "passed" : "refused"),
    () => "threw",
  );
  void pending.then(() => (answered = true));
  const hung = (async () => {
    while (!answered && store.hung === before) await new Promise((r) => setTimeout(r, 5));
    // A turn for anything else this request has in flight to answer first.
    await new Promise((r) => setTimeout(r, 20));
    return "hung";
  })();
  expect(await Promise.race([pending, hung])).not.toBe("passed");
}

/** A hello with the store up, which `runnerInCell` verifies and records. */
async function verify(cell = CELL_1) {
  const mode = store.mode;
  store.mode = "up";
  try {
    expect(passed(await hello("s1", HELD, cell))).toBe(true);
  } finally {
    store.mode = mode;
  }
}

describe.each(["throw", "hang"] as const)("a hub's held runner's hello with the store's reads set to %s (AFK-2960)", (mode) => {
  beforeAll(() => {
    links.set("s1", { token: HELD });
  });
  afterAll(() => {
    links.delete("s1");
    store.mode = "up";
  });
  beforeEach(async () => {
    forgetSessionCells();
    links.set("s1", { token: HELD });
    await verify();
    store.mode = mode;
  });

  it("answers 200 to the held runner's hello carrying the cell token it was verified with", async () => {
    const res = await hello("s1", HELD, CELL_1);
    expect(passed(res)).toBe(true);
    expect(res.status).toBe(200);
  });

  it("answers no 200 with another cell's token, or none", async () => {
    await noTwoHundred(() => hello("s1", HELD, CELL_2));
    await noTwoHundred(() => hello("s1", HELD, null));
  });

  it("answers no 200 to a runner it doesn't hold, a held token for another session, or another route", async () => {
    await noTwoHundred(() => hello("s1", "not-the-token", CELL_1));
    await noTwoHundred(() => hello("s2", HELD, CELL_1));
    await noTwoHundred(() => hello("s1", HELD, CELL_1, "events"));
  });

  it("answers no 200 once the link retires, or is replaced by a new link", async () => {
    links.delete("s1");
    await noTwoHundred(() => hello("s1", HELD, CELL_1));
    links.set("s1", { token: HELD });
    // A new link, though its token matches, was never verified.
    await noTwoHundred(() => hello("s1", HELD, CELL_1));
  });

  it("answers no 200 after forgetSessionCells", async () => {
    forgetSessionCells();
    await noTwoHundred(() => hello("s1", HELD, CELL_1));
  });

  it("answers no 200 after a forget made through another copy of runner-in-cell", async () => {
    vi.resetModules();
    (await import("@/lib/cells/runner-in-cell")).forgetSessionCells();
    await noTwoHundred(() => hello("s1", HELD, CELL_1));
  });
});

describe("recording a hub's held runner's cell (AFK-2960)", () => {
  afterAll(() => {
    links.delete("s1");
    store.mode = "up";
  });

  it("records nothing a check refused: a cell that doesn't serve the client", async () => {
    forgetSessionCells();
    links.set("s1", { token: HELD });
    expect(passed(await hello("s1", HELD, CELL_2))).toBe(false);
    store.mode = "throw";
    await noTwoHundred(() => hello("s1", HELD, CELL_2));
    store.mode = "up";
  });

  it("records nothing a forget overtook: the check reads again, and refuses a client moved meanwhile", async () => {
    const { runnerInCell } = await import("@/lib/cells/runner-in-cell");
    forgetSessionCells();
    links.set("s1", { token: HELD });
    // Acme moves to c2 while its client's cell, read as c1, is in flight.
    store.whileReadingClient = () => {
      store.whileReadingClient = undefined;
      store.acmeCell = "c2";
      forgetSessionCells();
    };
    const checking = runnerInCell("s1", CELL_1, HELD);
    try {
      expect(await checking).toBe(false);
      // Nor did either cache keep c1: asked again with the store up, it is still refused.
      expect(await runnerInCell("s1", CELL_1, HELD)).toBe(false);
      store.mode = "throw";
      await noTwoHundred(() => hello("s1", HELD, CELL_1));
    } finally {
      store.mode = "up";
      store.acmeCell = "c1";
    }
  });

  it("records the answer of a check a forget overtook once it reads again", async () => {
    const { runnerInCell } = await import("@/lib/cells/runner-in-cell");
    forgetSessionCells();
    links.set("s1", { token: HELD });
    const checking = runnerInCell("s1", CELL_1, HELD);
    forgetSessionCells();
    expect(await checking).toBe(true);
    store.mode = "throw";
    try {
      expect(passed(await hello("s1", HELD, CELL_1))).toBe(true);
    } finally {
      store.mode = "up";
    }
  });
});
