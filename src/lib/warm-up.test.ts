import { describe, expect, it, vi } from "vitest";
import { isAutomated } from "./automated";
import { WARM_ROUTES, WARM_UP_HEADER } from "./warm-up-key";
import { WARM_UP_AGENT, holdForWarmUp, preWarm, waitForWarmUp, warmBeforeServing, warmRoutes, type WarmWorld } from "./warm-up";

function aWorld(answer: (url: string, init: RequestInit) => Promise<Response>) {
  const asked: { url: string; init: RequestInit }[] = [];
  const log: string[] = [];
  const world: WarmWorld = {
    fetch: (url, init) => (asked.push({ url, init }), answer(url, init)),
    origin: "http://127.0.0.1:2350",
    key: "k".repeat(64),
    now: () => Date.now(),
    log: (line) => void log.push(line),
  };
  return { world, asked, log };
}

describe("warmRoutes (AFK-4636)", () => {
  it("asks for every route people open first, at once, with the key and a software agent, and reads each to its end", async () => {
    let read = 0;
    const w = aWorld(async () => {
      const body = new ReadableStream({
        pull(c) {
          read++;
          c.enqueue(new TextEncoder().encode("<html>"));
          c.close();
        },
      });
      return new Response(body, { status: 200 });
    });
    const out = await warmRoutes(w.world, Date.now() + 5_000);
    expect(w.asked.map((a) => a.url)).toEqual(WARM_ROUTES.map((r) => `http://127.0.0.1:2350${r}`));
    for (const { init } of w.asked) {
      const h = init.headers as Record<string, string>;
      expect(h[WARM_UP_HEADER]).toBe("k".repeat(64));
      expect(h["user-agent"]).toBe(WARM_UP_AGENT);
    }
    expect(isAutomated(WARM_UP_AGENT)).toBe(true);
    expect(read).toBe(WARM_ROUTES.length);
    expect(out).toEqual({ warmed: WARM_ROUTES.length, failed: [] });
    expect(w.log[0]).toMatch(/^warmed 6 routes in \d+ ms$/);
  });

  it("stops at its bound and says which routes it didn't warm", async () => {
    const w = aWorld((url, init) =>
      url.endsWith("/plan")
        ? new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))))
        : Promise.resolve(new Response("ok")),
    );
    const started = Date.now();
    const out = await warmRoutes(w.world, started + 50);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(out.warmed).toBe(5);
    expect(out.failed).toEqual(["/plan past the bound"]);
  });

  it("counts a refusal or an error as not warmed, and never throws", async () => {
    const w = aWorld(async (url) => {
      if (url.endsWith("/inbox")) throw new Error("socket hang up");
      return new Response("no", { status: url.endsWith("/api/status") ? 403 : 200 });
    });
    const out = await warmRoutes(w.world, Date.now() + 5_000);
    expect(out.warmed).toBe(3);
    expect(out.failed.sort()).toEqual(["/api/inbox socket hang up", "/api/status 403", "/inbox socket hang up"]);
  });
});

describe("the hold while it warms (AFK-4636)", () => {
  it("holds until ended, then holds nothing", async () => {
    const hold = holdForWarmUp(Date.now() + 60_000);
    const held = waitForWarmUp();
    expect(held).not.toBeNull();
    hold.end();
    await held;
    await Promise.resolve();
    expect(waitForWarmUp()).toBeNull();
  });

  it("lets go at its bound though nothing ends it", async () => {
    vi.useFakeTimers();
    try {
      holdForWarmUp(Date.now() + 5_000);
      const held = waitForWarmUp();
      let done = false;
      void held!.then(() => (done = true));
      await vi.advanceTimersByTimeAsync(4_999);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("on a single server, holds from the moment it starts, before its first request is sent", async () => {
    const env = process.env.NODE_ENV;
    (process.env as Record<string, string>).NODE_ENV = "production";
    let asked = 0;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => (asked++, new Response("ok")));
    try {
      const ahead: string[] = [];
      const warming = warmBeforeServing(Date.now() + 5_000, true, () => void ahead.push(`ahead after ${asked} routes`));
      // Synchronously: anything the gate sees from now waits.
      expect(waitForWarmUp()).not.toBeNull();
      await warming;
      expect(fetch).toHaveBeenCalledTimes(WARM_ROUTES.length);
      await Promise.resolve();
      expect(waitForWarmUp()).toBeNull();
      // Releases is read ahead once, after the routes, with the gate let go (AFK-13204).
      expect(ahead).toEqual([`ahead after ${WARM_ROUTES.length} routes`]);
    } finally {
      fetch.mockRestore();
      (process.env as Record<string, string | undefined>).NODE_ENV = env;
    }
  });

  it("warms without holding anyone where it holds nothing, as a pre-warmed leader does (AFK-10628)", async () => {
    const env = process.env.NODE_ENV;
    (process.env as Record<string, string>).NODE_ENV = "production";
    let asked = 0;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => (asked++, new Response("ok")));
    try {
      const ahead: number[] = [];
      const warming = warmBeforeServing(Date.now() + 5_000, false, () => void ahead.push(asked));
      expect(waitForWarmUp()).toBeNull();
      await warming;
      expect(fetch).toHaveBeenCalledTimes(WARM_ROUTES.length);
      expect(ahead).toEqual([WARM_ROUTES.length]);
    } finally {
      fetch.mockRestore();
      (process.env as Record<string, string | undefined>).NODE_ENV = env;
    }
  });

  it("on a standby, reads Releases ahead once after the routes, and its readiness waits on none of it (AFK-13204)", async () => {
    const env = process.env.NODE_ENV;
    (process.env as Record<string, string>).NODE_ENV = "production";
    let asked = 0;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => (asked++, new Response("ok")));
    try {
      const ahead: number[] = [];
      let readAhead = () => {};
      const reading = new Promise<void>((r) => (readAhead = r));
      // A read ahead that never ends by itself: the pre-warm ends regardless.
      await preWarm(() => void (ahead.push(asked), reading));
      expect(asked).toBe(WARM_ROUTES.length);
      expect(ahead).toEqual([WARM_ROUTES.length]);
      readAhead();
    } finally {
      fetch.mockRestore();
      (process.env as Record<string, string | undefined>).NODE_ENV = env;
    }
  });

  it("warms nothing and holds nothing under next dev", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    try {
      const ahead: string[] = [];
      await warmBeforeServing(Date.now() + 5_000, true, () => void ahead.push("serving"));
      await preWarm(() => void ahead.push("pre-warm"));
      expect(fetch).not.toHaveBeenCalled();
      expect(waitForWarmUp()).toBeNull();
      expect(ahead).toEqual([]);
    } finally {
      fetch.mockRestore();
    }
  });
});
