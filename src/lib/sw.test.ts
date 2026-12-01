import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `public/sw.js`, run for real.
 *
 * The worker is a classic script in `public/` — nothing imports it, and no
 * browser in this repo's test kit runs a service worker — so it is loaded as
 * source and evaluated against a stub `self`. That keeps the thing under test
 * the file that actually ships, rather than a copy of its logic.
 *
 * What is worth asserting is the branch taken, because every branch here
 * exists for a browser that does something different: a window that answers,
 * a window that is frozen, and no window at all (TODO-114).
 */

const SOURCE = readFileSync(
  fileURLToPath(new URL("../../public/sw.js", import.meta.url)),
  "utf8",
);

const ORIGIN = "https://box.tailnet.ts.net";

/** A cache that stores Responses in a Map — the same three methods sw.js uses. */
function fakeCaches() {
  const stores = new Map<string, Map<string, Response>>();
  return {
    stores,
    async open(name: string) {
      if (!stores.has(name)) stores.set(name, new Map());
      const store = stores.get(name)!;
      return {
        async put(key: string, value: Response) {
          store.set(key, value);
        },
        async match(key: string) {
          return store.get(key);
        },
        async delete(key: string) {
          return store.delete(key);
        },
      };
    },
  };
}

/**
 * A window the worker can talk to. `answers` is the whole point: a window that
 * acknowledges is a live page, one that doesn't is frozen or too old to know
 * the message.
 */
function fakeWindow({
  url = `${ORIGIN}/board`,
  answers = true,
  hasNavigate = true,
}: { url?: string; answers?: boolean; hasNavigate?: boolean } = {}) {
  const client: Record<string, unknown> = {
    url,
    focused: false,
    told: [] as unknown[],
    navigatedTo: null as string | null,
    focus: vi.fn(async () => {
      client.focused = true;
    }),
    postMessage: vi.fn((message: unknown, transfer?: { post(m: unknown): void }[]) => {
      (client.told as unknown[]).push(message);
      if (answers) transfer?.[0]?.post({ ok: true });
    }),
  };
  if (hasNavigate) {
    client.navigate = vi.fn(async (to: string) => {
      client.navigatedTo = to;
    });
  }
  return client;
}

/** Evaluate sw.js against a stub environment and hand back its handlers. */
function loadWorker(windows: Record<string, unknown>[]) {
  const handlers = new Map<string, (event: unknown) => void>();
  const caches = fakeCaches();
  const openWindow = vi.fn(async () => null);
  const self = {
    location: { origin: ORIGIN },
    registration: {
      // Typed args, so the assertions below can read the call back.
      showNotification: vi.fn(
        async (_title: string, _options: { data: { url: string; keys?: string[] }; tag: string }) =>
          undefined,
      ),
      shown: [] as { tag: string; close: ReturnType<typeof vi.fn> }[],
      getNotifications: vi.fn(async function (this: void, filter?: { tag?: string }) {
        return self.registration.shown.filter((n) => !filter?.tag || n.tag === filter.tag);
      }),
    },
    clients: {
      claim: vi.fn(async () => undefined),
      matchAll: vi.fn(async () => windows),
      openWindow,
    },
    addEventListener(type: string, handler: (event: unknown) => void) {
      handlers.set(type, handler);
    },
  };

  // A MessageChannel whose port2 is the handle the fake window posts back on.
  class StubMessageChannel {
    port1: { onmessage: ((e: { data: unknown }) => void) | null } = {
      onmessage: null,
    };
    port2 = { post: (data: unknown) => this.port1.onmessage?.({ data }) };
  }

  new Function("self", "caches", "MessageChannel", SOURCE)(
    self,
    caches,
    StubMessageChannel,
  );

  /** Fire an event and await whatever the handler passed to waitUntil. */
  async function fire(type: string, event: Record<string, unknown>) {
    let waited: Promise<unknown> = Promise.resolve();
    handlers.get(type)!({ ...event, waitUntil: (p: Promise<unknown>) => (waited = p) });
    return waited;
  }

  return { self, caches, openWindow, fire };
}

/** Ask the worker for the stashed target, the way PushDeepLink does. */
async function askForPending(worker: ReturnType<typeof loadWorker>) {
  let answer: unknown;
  await worker.fire("message", {
    data: { type: "afk:take-pending" },
    ports: [{ postMessage: (data: { url: unknown }) => (answer = data.url) }],
  });
  return answer;
}

const TARGET = "/p/afk/explorations?session=abc";

const click = (url?: string) => ({
  notification: { close: vi.fn(), data: url === undefined ? {} : { url } },
});

describe("push", () => {
  it("shows what the payload says and carries its url to the click", async () => {
    const worker = loadWorker([]);
    await worker.fire("push", {
      data: { json: () => ({ title: "TODO-114 needs you", body: "asked you a question", url: TARGET, tag: "session-abc" }) },
    });

    const [title, options] = worker.self.registration.showNotification.mock.calls[0];
    expect(title).toBe("TODO-114 needs you");
    // Relayed verbatim: `hrefForSession` is the only thing that spells a
    // session link, and a worker that rebuilt one would be a second speller
    // (TODO-104).
    expect(options.data.url).toBe(TARGET);
    expect(options.tag).toBe("session-abc");
  });

  it("still shows something when the payload is unreadable", async () => {
    const worker = loadWorker([]);
    await worker.fire("push", {
      data: {
        json: () => {
          throw new Error("not ours");
        },
      },
    });
    // iOS revokes the subscription of an app that receives a push silently.
    expect(worker.self.registration.showNotification).toHaveBeenCalledOnce();
  });

  it("carries an Inbox push's item keys, so an open app can close it once they leave (AFK-686)", async () => {
    const worker = loadWorker([]);
    await worker.fire("push", {
      data: { json: () => ({ title: "AFK-1's Do asks", body: "Which?", url: "/inbox?item=question%3Aq", tag: "inbox:question:q", keys: ["question:q"] }) },
    });
    const [, options] = worker.self.registration.showNotification.mock.calls[0];
    expect(options.data.keys).toEqual(["question:q"]);
  });

  it("closes the notification a close push names, and shows nothing (AFK-686)", async () => {
    const worker = loadWorker([]);
    const mine = { tag: "inbox:ask:a", close: vi.fn() };
    const other = { tag: "inbox:ask:b", close: vi.fn() };
    worker.self.registration.shown.push(mine, other);
    await worker.fire("push", { data: { json: () => ({ close: "inbox:ask:a" }) } });
    expect(mine.close).toHaveBeenCalledOnce();
    expect(other.close).not.toHaveBeenCalled();
    expect(worker.self.registration.showNotification).not.toHaveBeenCalled();
  });
});

describe("notificationclick", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("tells a live window where to go rather than moving it", async () => {
    const window = fakeWindow();
    const worker = loadWorker([window]);

    await worker.fire("notificationclick", click(TARGET));

    expect(window.focused).toBe(true);
    expect(window.told).toEqual([{ type: "afk:navigate", url: TARGET }]);
    // The window is going there itself, so neither fallback fires.
    expect(window.navigate).not.toHaveBeenCalled();
    expect(worker.openWindow).not.toHaveBeenCalled();
    // And nothing is left behind to move it a second time later.
    expect(await askForPending(worker)).toBeNull();
  });

  it("falls back to navigate() when the window never answers", async () => {
    const window = fakeWindow({ answers: false });
    const worker = loadWorker([window]);

    const done = worker.fire("notificationclick", click(TARGET));
    await vi.advanceTimersByTimeAsync(2_000);
    await done;

    expect(window.navigatedTo).toBe(TARGET);
    // The note stands: a frozen window that thaws will ask, and this is the
    // only thing that answers it if navigate() was a no-op too.
    expect(await askForPending(worker)).toBe(TARGET);
  });

  it("survives a window with no navigate() at all", async () => {
    const window = fakeWindow({ answers: false, hasNavigate: false });
    const worker = loadWorker([window]);

    const done = worker.fire("notificationclick", click(TARGET));
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(done).resolves.not.toThrow();

    expect(await askForPending(worker)).toBe(TARGET);
  });

  it("opens a window when nothing is open, and leaves the target for it", async () => {
    const worker = loadWorker([]);

    await worker.fire("notificationclick", click(TARGET));

    expect(worker.openWindow).toHaveBeenCalledWith(TARGET);
    // The iOS launch race: openWindow may land on the restored page instead,
    // and the note is what the booting page asks for.
    expect(await askForPending(worker)).toBe(TARGET);
  });

  it("ignores windows from another origin", async () => {
    const foreign = fakeWindow({ url: "https://example.com/whatever" });
    const worker = loadWorker([foreign]);

    await worker.fire("notificationclick", click(TARGET));

    expect(foreign.postMessage).not.toHaveBeenCalled();
    expect(worker.openWindow).toHaveBeenCalledWith(TARGET);
  });

  it("falls back to the root when the payload named nowhere", async () => {
    const worker = loadWorker([]);
    await worker.fire("notificationclick", click());
    expect(worker.openWindow).toHaveBeenCalledWith("/");
  });
});

describe("the pending target", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("is handed over once and then gone", async () => {
    const worker = loadWorker([]);
    await worker.fire("notificationclick", click(TARGET));

    expect(await askForPending(worker)).toBe(TARGET);
    // A second ask — the next visibilitychange — must not move you again.
    expect(await askForPending(worker)).toBeNull();
  });

  it("goes stale rather than yanking you into a session much later", async () => {
    const worker = loadWorker([]);
    await worker.fire("notificationclick", click(TARGET));

    await vi.advanceTimersByTimeAsync(120_001);

    expect(await askForPending(worker)).toBeNull();
  });

  it("answers nothing when no tap has happened", async () => {
    const worker = loadWorker([]);
    expect(await askForPending(worker)).toBeNull();
  });
});
