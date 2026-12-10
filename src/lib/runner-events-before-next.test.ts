import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Runners' outbox posts answered by the board's server before Next
 * (AFK-13190): what the gate takes gets the route's own answer with the
 * board's headers, and anything else goes on to Next untouched.
 */

const gate = vi.hoisted(() => ({ verdict: "s1" as string | null | Error }));
const route = vi.hoisted(() => ({ seen: [] as { id: string; headers: Record<string, string>; body: string }[], fails: false }));

vi.mock("./runner-events-gate", async (actual) => ({
  ...(await actual<typeof import("./runner-events-gate")>()),
  beforeNext: async () => {
    // As the gate's own lookups do, it resumes before it answers.
    await Promise.resolve();
    if (gate.verdict instanceof Error) throw gate.verdict;
    return gate.verdict;
  },
}));
vi.mock("./runner-events", () => ({
  answerEvents: async (req: Request, id: string) => {
    const body = await req.text();
    if (route.fails) throw new Error("the store went away");
    route.seen.push({ id, headers: Object.fromEntries(req.headers), body });
    return Response.json({ acked: 7, watched: false });
  },
}));

const { answerBeforeNext } = await import("./runner-events-before-next");
const { log } = await import("./log");
const { withRequestNote } = await import("./request-note");
const { closeWindow, forgetThreadShare, noteHeldLook } = await import("./thread-share");

let server: http.Server;
let base: string;
let nexts = 0;

beforeAll(async () => {
  // Inside a request's note, as route timings serve it.
  const note = () => ({ source: "line" as const, route: "POST /api/runner/[id]/events", statements: 0, bytes: null });
  server = http.createServer((req, res) =>
    withRequestNote(note(), () => answerBeforeNext(req, res, () => {
      nexts++;
      res.writeHead(299, { "content-type": "text/plain" });
      req.resume();
      req.on("end", () => res.end("next"));
      return true;
    })),
  );
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

beforeEach(() => {
  gate.verdict = "s1";
  route.seen = [];
  route.fails = false;
  nexts = 0;
});

const post = (path: string, headers: Record<string, string> = {}, method = "POST") =>
  fetch(`${base}${path}`, { method, headers: { authorization: "Bearer t", ...headers }, body: method === "GET" ? undefined : '{"events":[]}' });

describe("a runner's outbox post before Next (AFK-13190)", () => {
  it("answers a post the gate takes with the route's answer and the board's headers", async () => {
    const res = await post("/api/runner/s1/events", { "x-afk-person": "person:p-ada", "x-afk-sight": "{}", "x-afk-id-token": "tok", "x-afk-no-role": "1", "x-afk-pressed-by": "AFK-1" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ acked: 7, watched: false });
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(nexts).toBe(0);
    expect(route.seen).toHaveLength(1);
    expect(route.seen[0].id).toBe("s1");
    expect(route.seen[0].body).toBe('{"events":[]}');
    expect(route.seen[0].headers.authorization).toBe("Bearer t");
    // Only the proxy says these, and a request never does (`PROXY_SAYS`).
    for (const h of ["x-afk-person", "x-afk-sight", "x-afk-id-token", "x-afk-no-role", "x-afk-pressed-by"]) expect(route.seen[0].headers[h]).toBeUndefined();
  });

  it("hands a post the gate doesn't take on to Next", async () => {
    gate.verdict = null;
    const res = await post("/api/runner/s1/events");
    expect(res.status).toBe(299);
    expect(await res.text()).toBe("next");
    expect(route.seen).toHaveLength(0);
  });

  it("hands a post on to Next where its gate throws", async () => {
    gate.verdict = new Error("the store went away");
    const res = await post("/api/runner/s1/events");
    expect(res.status).toBe(299);
    expect(route.seen).toHaveLength(0);
  });

  it("answers 500, and never Next, where the route throws once the body is being read", async () => {
    route.fails = true;
    const res = await post("/api/runner/s1/events");
    expect(res.status).toBe(500);
    expect(nexts).toBe(0);
  });

  it("hands anything but a runner's POST straight on to Next", async () => {
    expect((await post("/api/runner/s1/events", {}, "GET")).status).toBe(299);
    expect((await post("/api/todos")).status).toBe(299);
    expect(nexts).toBe(2);
  });
});

describe("a post answered before Next in a thread-share window (AFK-13770)", () => {
  it("times its gate and its answer as parts of its own", async () => {
    const info = vi.spyOn(log, "info").mockImplementation(() => {});
    const at = Date.now();
    [at - 2_000, at - 1_000, at].forEach((t) => noteHeldLook(t, 1_500, 1_000));
    try {
      expect((await post("/api/runner/s1/events")).status).toBe(200);
      const share = await closeWindow();
      const parts = share!.routeParts!.find((p) => p.route === "POST /api/runner/[id]/events")!;
      expect(parts.requests).toBe(1);
      expect(parts.parts.map((p) => p.name)).toEqual(expect.arrayContaining(["gate", "answer"]));
    } finally {
      forgetThreadShare();
      info.mockRestore();
    }
  });
});
