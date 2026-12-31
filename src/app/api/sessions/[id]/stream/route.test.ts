import { EventEmitter } from "node:events";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createServer, request, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { createGunzip } from "node:zlib";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { appendSessionEvent, createSession, setSessionCliId, setSessionOwner, setSessionStatus } from "@/lib/store/bound/sessions";
import { setOwnerOfSession } from "@/lib/owners";
import { signInPerson } from "@/lib/store/bound/people";
import { hereNow } from "@/lib/here-now";
import { PERSON_HEADER } from "@/lib/sign-in";
import type { SessionEvent } from "@/lib/domain/chrome-status";
import type { SessionState } from "@/lib/transcript";
import { seedTranscript } from "@/lib/hub-seed-long-exploration";
import { connection } from "@/lib/store/bound/connection";
import { forgetRules } from "@/lib/redaction-rules";
import { SECRETS_DIR } from "@/lib/repo-path";
import { GET } from "./route";

const require = createRequire(import.meta.url);
const compression = require("next/dist/compiled/compression") as () => (req: IncomingMessage, res: ServerResponse, next: () => void) => void;
const { NodeNextRequest, NodeNextResponse } = require("next/dist/server/base-http/node");
const { sendResponse } = require("next/dist/server/send-response");

/**
 * What a viewer is handed when it opens the stream (AFK-139): one frame with
 * the conversation as it stands, then whatever happens next.
 */

/** What a person's browser sends: a stream with no agent is software's, and counts as nobody (AFK-3107). */
const BROWSER = {
  headers: { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36" },
};

/** A session with `n` user turns in front of it. */
async function seeded(n: number): Promise<string> {
  const session = await createSession("todo", crypto.randomUUID(), "A long one");
  for (let i = 0; i < n; i++) {
    await appendSessionEvent(session.id, "user_input", { text: `turn ${i}` });
  }
  return session.id;
}

/** What the read of a session's newest rows fails with, where a test has it fail. */
const tailFault = vi.hoisted(() => ({ message: null as string | null }));
vi.mock("@/lib/store/bound/sessions", async (original) => {
  const real = await original<typeof import("@/lib/store/bound/sessions")>();
  return {
    ...real,
    sessionTailRows: (id: string, limit: number) => (tailFault.message ? Promise.reject(new Error(tailFault.message)) : real.sessionTailRows(id, limit)),
  };
});

/**
 * The stream as a browser that takes gzip gets it (AFK-14905): GET's
 * response sent through Next's own compression and `sendResponse`, in the
 * order `router-server.js` runs them, as `route-compression.test.ts` drives
 * them. Its text is gunzipped as the bytes arrive.
 */
function throughNext(id: string): Promise<{ headers: IncomingHttpHeaders; until: (wanted: (text: string) => boolean) => Promise<string>; ended: () => Promise<void>; close: () => void }> {
  const server = createServer(async (req, res) => {
    compression()(req, res, () => {});
    const answer = await GET(new Request(`http://x${req.url}`, { headers: req.headers as Record<string, string> }), { params: Promise.resolve({ id }) });
    void sendResponse(new NodeNextRequest(req), new NodeNextResponse(res), answer);
  });
  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      const headers = { ...BROWSER.headers, "accept-encoding": "gzip, deflate, br, zstd" };
      const req = request({ port, host: "127.0.0.1", path: `/api/sessions/${id}/stream?from=0`, headers }, (res) => {
        const unzip = createGunzip();
        let text = "";
        let done = false;
        unzip.on("data", (chunk: Buffer) => (text += chunk.toString()));
        const end = new Promise<void>((r) => unzip.on("end", () => r()));
        void end.then(() => (done = true));
        res.pipe(unzip);
        resolve({
          headers: res.headers,
          // The text once `wanted` holds of it, failing where nothing more arrives within a second, as a frame held in the gzip would.
          until: async (wanted) => {
            const deadline = Date.now() + 1_000;
            while (!wanted(text)) {
              if (done || Date.now() > deadline) throw new Error(`nothing more arrived; the text so far ends ${JSON.stringify(text.slice(-80))}`);
              await new Promise((r) => setTimeout(r, 10));
            }
            return text;
          },
          ended: () => end,
          close: () => {
            req.destroy();
            server.closeAllConnections();
            server.close();
          },
        });
      });
      req.on("error", reject);
      req.end();
    });
  });
}

/** Every SSE frame the stream sent, as `{ id, event, data }`. */
async function frames(id: string, from = 0) {
  const res = await GET(new Request(`http://x/api/sessions/${id}/stream?from=${from}`, BROWSER), {
    params: Promise.resolve({ id }),
  });
  const body = await new Response(res.body).text();
  return body
    .split("\n\n")
    .filter((block) => block.includes("data:"))
    .map((block) => {
      const line = (prefix: string) =>
        block.split("\n").find((l) => l.startsWith(prefix))?.slice(prefix.length);
      return {
        id: line("id: "),
        event: line("event: ") ?? "message",
        data: JSON.parse(line("data: ")!),
      };
    });
}

async function state(id: string, from = 0): Promise<SessionState> {
  const [first] = await frames(id, from);
  expect(first.event).toBe("state");
  return first.data as SessionState;
}

/**
 * The frame itself. Its whole job is choosing between the events and the fold
 * of them, and getting the fold's starting point right — the one thing here
 * that is easy to get wrong and silent when it is.
 *
 * These sessions have no live process, so the stream sends its frame, says
 * `detached` and closes: the shape a viewer arriving at a finished session
 * gets, and the one that can be read to the end.
 */
describe("the stream's state frame", () => {
  it("leads with the conversation, before anything else", async () => {
    const sent = await frames(await seeded(3));
    // Then what the reader may do there (AFK-1039): with no person's sight, everything.
    expect(sent.map((f) => f.event)).toEqual(["state", "reader", "detached"]);
    expect(sent[1].data).toMatchObject({ steers: true });
  });

  it("hands back the events themselves when there are few", async () => {
    const first = await state(await seeded(3));
    expect(first.kind).toBe("delta");
    if (first.kind !== "delta") throw new Error("unreachable");
    expect(first.events).toHaveLength(3);
    expect(first.seq).toBe(first.events[2].seq);
  });

  it("folds instead once there are enough of them to hurt", async () => {
    const first = await state(await seeded(600));
    expect(first.kind).toBe("snapshot");
    if (first.kind !== "snapshot") throw new Error("unreachable");
    expect(first.snapshot.items).toHaveLength(600);
  });

  it("folds from the top, not from where the viewer is", async () => {
    // The subtle one. A viewer 600 events behind still needs the 601 in front
    // of those: a fold is the whole conversation or it is nothing, and one
    // started halfway would quietly serve a transcript missing its head.
    const first = await state(await seeded(1201), 600);
    expect(first.kind).toBe("snapshot");
    if (first.kind !== "snapshot") throw new Error("unreachable");
    expect(first.snapshot.items).toHaveLength(1201);
    expect(first.snapshot.items[0]).toMatchObject({ kind: "user", text: "turn 0" });
  });

  it("leaves a viewer who has seen everything where it is", async () => {
    const id = await seeded(3);
    const { seq } = await state(id);
    const caught = await state(id, seq);
    expect(caught.kind).toBe("delta");
    if (caught.kind !== "delta") throw new Error("unreachable");
    expect(caught.events).toEqual([]);
    // Not zero — reconnecting from there would replay the whole transcript.
    expect(caught.seq).toBe(seq);
  });

  it("carries the session's own status on a fold, which no event will say", async () => {
    const id = await seeded(600);
    await setSessionStatus(id, "ended");
    const first = await state(id);
    expect(first.kind).toBe("snapshot");
    if (first.kind !== "snapshot") throw new Error("unreachable");
    expect(first.status).toBe("ended");
  });

  it("ids the frame, so a reconnect is never served the fold twice", async () => {
    // EventSource reconnects to the URL it was opened with, so `?from=` stays
    // at whatever it was; `Last-Event-ID` is what carries the truth back.
    const id = await seeded(600);
    const [first] = await frames(id);
    const res = await GET(
      new Request(`http://x/api/sessions/${id}/stream?from=0`, {
        headers: { "last-event-id": first.id! },
      }),
      { params: Promise.resolve({ id }) },
    );
    const body = await new Response(res.body).text();
    const resumed = JSON.parse(body.split("data: ")[1].split("\n")[0]) as SessionState;
    expect(resumed.kind).toBe("delta");
    if (resumed.kind !== "delta") throw new Error("unreachable");
    expect(resumed.events).toEqual([]);
  });

  it("404s a session that does not exist", async () => {
    const res = await GET(new Request("http://x/api/sessions/nope/stream"), {
      params: Promise.resolve({ id: "nope" }),
    });
    expect(res.status).toBe(404);
  });
});

/** A `read_design` result as the SDK hands it over (AFK-3672): its pictures in content, and again in `tool_use_result`. */
const PNG = "iVBORw0KGgo".repeat(400_000);
function designResult(): Record<string, unknown> {
  const picture = (data: string) => ({ type: "image", source: { type: "base64", media_type: "image/png", data } });
  return {
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "d1", content: [{ type: "text", text: "boards: 2" }, picture(PNG), picture(PNG)] }] },
    // A copy the store keeps whole, as rows stored before AFK-3673 hold it.
    tool_use_result: [{ type: "text", text: "boards: 2" }, picture(`${PNG}x`)],
  };
}

/** Whether anything in `value` still carries a picture's bytes or a `tool_use_result`. */
function heavy(value: unknown): boolean {
  const json = JSON.stringify(value);
  return json.includes("iVBORw0KGgo") || json.includes("tool_use_result");
}

describe("a long session's newest rows, ahead of its transcript (AFK-15279)", () => {
  /** A session of `n` people's messages and then the agent's reply, which prints a key. */
  async function replied(n: number): Promise<string> {
    const id = await seeded(0);
    await seedTranscript(connection.db, id, Array.from({ length: n }, (_, i) => ({ type: "user_input" as const, payload: { text: `turn ${i}` } })), new Date());
    await appendSessionEvent(id, "sdk", { type: "assistant", message: { content: [{ type: "text", text: `the key is ${["ksk", "_", "Fk3QmZp9wB7xLr2Tn8Vc", "Yd4H"].join("")}` }] } });
    return id;
  }
  const events = (sent: { event: string }[]) => sent.map((f) => f.event);

  it("go in a frame of their own before the state frame, which still carries the whole", async () => {
    const id = await replied(600);
    const [tail, first] = await frames(id);
    expect(tail).toMatchObject({ event: "tail", data: { items: [{ kind: "text", text: "the key is [redacted: Kiro key …Yd4H]" }] } });
    // No seq on it: a reconnect from here still asks for the conversation from the top.
    expect(tail.id).toBeUndefined();
    expect(first.event).toBe("state");
    expect(first.data.snapshot.items).toHaveLength(601);
    // Each row is the one the snapshot carries, id included.
    expect(first.data.snapshot.items.slice(-1)).toEqual(tail.data.items);
  });

  it("are not sent where the fold is kept, where few events are owed, or to a viewer with some already", async () => {
    const kept = await replied(600);
    await frames(kept);
    expect(events(await frames(kept))[0]).toBe("state");
    expect(events(await frames(await replied(3)))[0]).toBe("state");
    const { id: seq } = (await frames(await replied(3)))[0];
    expect(Number(seq)).toBeGreaterThan(0);
    expect(events(await frames(await replied(1_201), 1))[0]).toBe("state");
  });

  it("go ahead again once the redaction rules have moved, since the kept fold is then made again from the top", async () => {
    const id = await replied(600);
    await frames(id);
    expect(events(await frames(id))[0]).toBe("state");
    // A secret afk holds from now on: a new version of the rules.
    const file = path.join(SECRETS_DIR, `stream-route-test-${crypto.randomUUID()}`);
    mkdirSync(SECRETS_DIR, { recursive: true });
    writeFileSync(file, `held-later-${crypto.randomUUID()}`);
    try {
      forgetRules();
      expect(events(await frames(id)).slice(0, 2)).toEqual(["tail", "state"]);
      expect(events(await frames(id))[0]).toBe("state");
    } finally {
      rmSync(file, { force: true });
      forgetRules();
    }
  });

  it("are left out where they can't be read, and the state frame comes as ever", async () => {
    const id = await replied(600);
    tailFault.message = "the read was cancelled";
    try {
      const sent = await frames(id);
      expect(events(sent)[0]).toBe("state");
      expect(sent[0].data.snapshot.items).toHaveLength(601);
    } finally {
      tailFault.message = null;
    }
  });
});

describe("a picture in the stream (AFK-3672)", () => {
  it("sends a delta frame with no picture's bytes and no tool_use_result", async () => {
    const id = await seeded(3);
    await appendSessionEvent(id, "sdk", designResult());
    const [first] = await frames(id);
    expect(first.data.kind).toBe("delta");
    expect(first.data.events).toHaveLength(4);
    expect(heavy(first.data)).toBe(false);
    expect(first.data.events[3].payload.message.content[0].content[1]).toEqual({
      type: "image",
      source: { type: "base64", media_type: "image/png" },
    });
    expect(JSON.stringify(first.data).length).toBeLessThan(2_000);
  });

  it("folds a snapshot of the same slimmed events, showing each picture as [image]", async () => {
    const id = await seeded(600);
    await appendSessionEvent(id, "sdk", {
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "d1", name: "mcp__harness__read_design", input: { design: "x" } }] },
    });
    await appendSessionEvent(id, "sdk", designResult());
    // The call's row goes ahead of the snapshot (AFK-15279), as light as it is there.
    const [ahead, first] = await frames(id);
    expect(ahead.event).toBe("tail");
    expect(heavy(ahead.data)).toBe(false);
    expect(first.data.kind).toBe("snapshot");
    expect(heavy(first.data)).toBe(false);
    const tool = (first.data as Extract<SessionState, { kind: "snapshot" }>).snapshot.items.find((i) => i.kind === "tool");
    expect(tool).toMatchObject({ result: "boards: 2\n[image]\n[image]" });
  });
});

/**
 * The live half: a session this process still owns relays what happens next,
 * on top of the frame that said where "next" starts. `SessionManager` keeps
 * its live sessions in a global map, so a stand-in can be put there without
 * mocking the module — and a stand-in is the point, since the alternative is
 * spawning a CLI to watch two events go past.
 */
describe("what the stream relays after the frame", () => {
  /** The two members of `LiveSession` this route touches. */
  function livePretender(id: string) {
    const emitter = new EventEmitter();
    let viewers = 0;
    const g = globalThis as {
      __harnessLiveSessions?: Map<string, unknown>;
      __harnessLiveArrivals?: EventEmitter;
    };
    const map = (g.__harnessLiveSessions ??= new Map());
    const pretender = {
      emitter,
      addViewer: () => {
        viewers++;
        let released = false;
        return () => {
          if (!released) viewers--;
          released = true;
        };
      },
    };
    // As `SessionManager.setLive` does: into the map, then announced.
    map.set(id, pretender);
    g.__harnessLiveArrivals?.emit(id, pretender);
    return {
      emitter,
      viewers: () => viewers,
      release: () => map.delete(id),
    };
  }

  it("relays only what the frame did not already carry", async () => {
    const id = await seeded(3);
    const live = livePretender(id);
    try {
      const res = await GET(new Request(`http://x/api/sessions/${id}/stream?from=0`, BROWSER), {
        params: Promise.resolve({ id }),
      });
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();

      let first = "";
      // `attached` is said as the viewer is counted, just behind the frame.
      while (!first.includes("event: attached")) first += decoder.decode((await reader.read()).value);
      expect(first.indexOf("event: state")).toBeLessThan(first.indexOf("event: attached"));
      const state = JSON.parse(first.split("data: ")[1].split("\n")[0]) as SessionState;
      // A browser is watching now, which is what decides whether a blocked
      // session is worth pushing to a phone.
      expect(live.viewers()).toBe(1);

      // Already in the frame — the seq guard has to drop it, or a viewer
      // arriving mid-turn sees the tail of its own catch-up twice.
      const stale: SessionEvent = {
        seq: state.seq,
        sessionId: id,
        type: "user_input",
        payload: { text: "already folded" },
        createdAt: "2026-09-09T00:00:00.000Z",
      };
      const fresh: SessionEvent = { ...stale, seq: state.seq + 1, payload: { text: "new" } };
      live.emitter.emit("event", stale);
      live.emitter.emit("event", fresh);

      let next = "";
      while (!next.includes('"text":"new"')) next += decoder.decode((await reader.read()).value);
      expect(next).not.toContain("already folded");
      await reader.cancel();
    } finally {
      live.release();
    }
  });

  it("relays a live picture without its bytes or tool_use_result (AFK-3672)", async () => {
    const id = await seeded(3);
    const live = livePretender(id);
    try {
      const res = await GET(new Request(`http://x/api/sessions/${id}/stream?from=0`, BROWSER), {
        params: Promise.resolve({ id }),
      });
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let first = "";
      while (!first.includes("event: attached")) first += decoder.decode((await reader.read()).value);
      const state = JSON.parse(first.split("data: ")[1].split("\n")[0]) as SessionState;
      const written: SessionEvent = {
        seq: state.seq + 1,
        sessionId: id,
        type: "sdk",
        payload: designResult(),
        createdAt: "2026-10-29T13:24:00.000Z",
      };
      live.emitter.emit("event", written);
      let next = "";
      while (!next.includes("boards: 2")) next += decoder.decode((await reader.read()).value);
      while (!next.includes("\n\n", next.indexOf("boards: 2"))) next += decoder.decode((await reader.read()).value);
      const frame = next.slice(next.indexOf(`id: ${written.seq}`)).split("\n\n")[0];
      const relayed = JSON.parse(frame.split("data: ")[1]) as SessionEvent;
      expect(heavy(relayed)).toBe(false);
      expect(frame.length).toBeLessThan(1_000);
      // The emitter's own event, which the store and other listeners read, is untouched.
      expect(heavy(written.payload)).toBe(true);
      await reader.cancel();
    } finally {
      live.release();
    }
  });

  it("relays an event written while the frame was being read (AFK-654)", async () => {
    const id = await seeded(3);
    const live = livePretender(id);
    try {
      const res = await GET(new Request(`http://x/api/sessions/${id}/stream?from=0`, BROWSER), {
        params: Promise.resolve({ id }),
      });
      // Listening already, before the catch-up is read: on Postgres the
      // frame is store round trips away, and an event in that window is in
      // neither the frame nor, subscribed only after it, the relay.
      const during: SessionEvent = {
        seq: 1_000_000,
        sessionId: id,
        type: "user_input",
        payload: { text: "mid-catch-up" },
        createdAt: "2026-10-10T00:00:00.000Z",
      };
      live.emitter.emit("event", during);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let body = "";
      while (!body.includes("mid-catch-up")) body += decoder.decode((await reader.read()).value);
      expect(body.indexOf("event: state")).toBeLessThan(body.indexOf("mid-catch-up"));
      await reader.cancel();
      expect(live.viewers()).toBe(0);
    } finally {
      live.release();
    }
  });

  it("lets the viewer go when the connection does", async () => {
    const id = await seeded(3);
    const live = livePretender(id);
    try {
      const res = await GET(new Request(`http://x/api/sessions/${id}/stream?from=0`, BROWSER), {
        params: Promise.resolve({ id }),
      });
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let body = "";
      while (!body.includes("event: attached")) body += decoder.decode((await reader.read()).value);
      expect(live.viewers()).toBe(1);
      // A viewer that leaks is a session that silently stops notifying.
      await reader.cancel();
      expect(live.viewers()).toBe(0);
    } finally {
      live.release();
    }
  });
  it("goes out gzipped through Next, and a live event written after the state frame arrives with nothing after it (AFK-14905)", async () => {
    const id = await seeded(3);
    const live = livePretender(id);
    const body = await throughNext(id);
    try {
      expect(body.headers["content-encoding"]).toBe("gzip");
      expect(body.headers["vary"]).toContain("Accept-Encoding");
      const first = await body.until((t) => t.includes("event: attached"));
      const state = JSON.parse(first.split("data: ")[1].split("\n")[0]) as SessionState;
      expect(live.viewers()).toBe(1);
      // Nothing is written after it: the flush after its own chunk is all that sends it.
      live.emitter.emit("event", { seq: state.seq + 1, sessionId: id, type: "user_input", payload: { text: "live" }, createdAt: "2026-12-23T00:00:00.000Z" } satisfies SessionEvent);
      const next = await body.until((t) => t.includes('"text":"live"'));
      expect(next).toContain(`id: ${state.seq + 1}\n`);
    } finally {
      body.close();
      live.release();
    }
  });
});

describe("a compressed stream nothing can resume (AFK-14905)", () => {
  it("says detached and ends, gzipped", async () => {
    const id = await seeded(600);
    const body = await throughNext(id);
    try {
      expect(body.headers["content-encoding"]).toBe("gzip");
      await body.ended();
      const text = await body.until(() => true);
      expect(text.split("\n\n").filter((b) => b.includes("event: ")).map((b) => /event: (\w+)/.exec(b)?.[1])).toEqual(["state", "reader", "detached"]);
    } finally {
      body.close();
    }
  });
});

// AFK-12742. A tab that closed while the stream said who reads it, or read
// whether the session can come back, had already cleaned up, and the stream
// went on to register its reader and its listener: the reader stayed here now
// and the listener held the stream, its session among it, for the life of
// the process.
describe("a tab that closes while the stream connects", () => {
  it("leaves no reader here now and no listener on the session", async () => {
    const id = await seeded(3);
    // A process carries it, so the stream would stay open for it: one with
    // nothing to follow closes itself, which cleans up whatever it holds.
    const live = { emitter: new EventEmitter(), addViewer: () => () => {} };
    const sessions = ((globalThis as { __harnessLiveSessions?: Map<string, unknown> }).__harnessLiveSessions ??= new Map());
    sessions.set(id, live);
    onTestFinished(() => void sessions.delete(id));
    const person = await signInPerson({ issuer: "https://stream.test", subject: `tab-${id}`, name: "Tab" });
    const res = await GET(new Request(`http://x/api/sessions/${id}/stream?from=0`, { headers: { ...BROWSER.headers, [PERSON_HEADER]: `person:${person.id}` } }), {
      params: Promise.resolve({ id }),
    });
    const reader = res.body!.getReader();
    // The state frame is sent whole before the reader is said, which awaits the store.
    const decoder = new TextDecoder();
    let body = "";
    while (!body.includes("\n\n")) body += decoder.decode((await reader.read()).value);
    expect(body).toContain("event: state");
    await reader.cancel();
    const here = (globalThis as { __afkHereNow?: Map<string, unknown> }).__afkHereNow;
    // At main the stream registers both within a few of the store's reads; wait past them.
    for (let i = 0; i < 25 && !here?.has(id); i++) await new Promise((r) => setTimeout(r, 20));
    expect(hereNow(id)).toEqual([]);
    expect(here?.has(id) ?? false).toBe(false);
  });
});

describe("the fold, kept (AFK-730)", () => {
  it("reads an ended session's log from the store once, however often it is opened", async () => {
    const { FOLD_PAGE, foldReads } = await import("@/lib/fold-cache");
    const id = await seeded(600);
    await setSessionStatus(id, "ended");
    const reads = foldReads();
    const first = await state(id);
    const second = await state(id);
    expect(second).toEqual(first);
    if (second.kind !== "snapshot") throw new Error("unreachable");
    expect(second.snapshot.items).toHaveLength(600);
    // The first open reads the log, a page at a time (AFK-11490); the second reads only the empty tail.
    expect(foldReads() - reads).toBe(Math.ceil(600 / FOLD_PAGE) + 1);
  });
});

/**
 * A stream follows its session from process to process (AFK-758): a revive
 * by anything but the panel's own message — a card answered in the Inbox, a
 * routed question — or an adoption after an install. Bound to the process it
 * found at connect, the panel went silent until you navigated away and back.
 */
describe("a stream that follows its session", () => {
  function pretend(id: string, onDrift: () => void = () => {}) {
    const emitter = new EventEmitter();
    let viewers = 0;
    const g = globalThis as {
      __harnessLiveSessions?: Map<string, unknown>;
      __harnessLiveArrivals?: EventEmitter;
    };
    const process = {
      emitter,
      status: "running" as string,
      accountDrift: async () => {
        onDrift();
        return null;
      },
      addViewer: () => {
        viewers++;
        let released = false;
        return () => {
          if (!released) viewers--;
          released = true;
        };
      },
    };
    return {
      emitter,
      viewers: () => viewers,
      /** End it, as `setStatus` does: the status first, then its event, and it stays in the map. */
      end: async (status: "ended" | "error") => {
        process.status = status;
        await setSessionStatus(id, status);
        emitter.emit("event", await appendSessionEvent(id, "status", { status }));
      },
      /** Make it the session's live process, as start, revive and adopt do. */
      arrive: () => {
        (g.__harnessLiveSessions ??= new Map()).set(id, process);
        g.__harnessLiveArrivals?.emit(id, process);
      },
    };
  }

  function forget(id: string) {
    (globalThis as { __harnessLiveSessions?: Map<string, unknown> }).__harnessLiveSessions?.delete(id);
  }

  /** Read until `done` holds of everything read so far. */
  async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, done: (body: string) => boolean) {
    const decoder = new TextDecoder();
    let body = "";
    while (!done(body)) {
      const { value, done: ended } = await reader.read();
      if (ended) throw new Error(`the stream closed, having sent: ${body}`);
      body += decoder.decode(value);
    }
    return body;
  }

  function open(id: string, from = 0) {
    return GET(new Request(`http://x/api/sessions/${id}/stream?from=${from}`, BROWSER), {
      params: Promise.resolve({ id }),
    }).then((res) => res.body!.getReader());
  }

  it("relays a revived process's events, including those written before it was followed, once each", async () => {
    const id = await seeded(1);
    const first = pretend(id);
    first.arrive();
    try {
      const reader = await open(id);
      await readUntil(reader, (b) => b.includes("event: attached"));
      expect(first.viewers()).toBe(1);

      // The session ended and an answered card revived it. Its new process
      // wrote its first event before anyone listened to it: only the store
      // has that one.
      const early = await appendSessionEvent(id, "user_input", { text: "early" });
      const second = pretend(id);
      second.arrive();
      const body = await readUntil(reader, (b) => b.includes('"text":"early"'));
      expect(body).toContain("event: attached");
      // The viewer moved with the subscription.
      expect(first.viewers()).toBe(0);
      expect(second.viewers()).toBe(1);

      // The live copy of an event the store read already relayed is dropped;
      // the dead process says nothing that reaches the viewer any more.
      const later = await appendSessionEvent(id, "user_input", { text: "later" });
      second.emitter.emit("event", early);
      first.emitter.emit("event", { ...later, seq: later.seq + 100, payload: { text: "ghost" } });
      second.emitter.emit("event", later);
      const rest = await readUntil(reader, (b) => b.includes('"text":"later"'));
      expect(rest).not.toContain('"text":"early"');
      expect(rest).not.toContain("ghost");

      await reader.cancel();
      expect(second.viewers()).toBe(0);
    } finally {
      forget(id);
    }
  });

  /* AFK-2754 retired AFK-1133's drift line: a pool's next account is the pick's at the revive, so nothing is said ahead of it, and nothing is polled. */
  it("says nothing of a process's account, and never asks the process for one", async () => {
    const id = await seeded(1);
    let asked = 0;
    const live = pretend(id, () => asked++);
    live.arrive();
    try {
      const reader = await open(id);
      const body = await readUntil(reader, (b) => b.includes("event: attached"));
      expect(body).not.toContain("event: account");
      await reader.cancel();
    } finally {
      forget(id);
    }
    expect(asked).toBe(0);
  });

  it("holds a resumable session open with no process, then says `attached` and relays when one comes", async () => {
    const id = await seeded(1);
    await setSessionCliId(id, "cli-1");
    try {
      const reader = await open(id);
      const before = await readUntil(reader, (b) => b.includes("event: detached"));
      expect(before).toContain('"resumable":true');

      const revived = pretend(id);
      const written = await appendSessionEvent(id, "user_input", { text: "answered" });
      revived.arrive();
      const after = await readUntil(reader, (b) => b.includes('"text":"answered"'));
      expect(after.indexOf("event: attached")).toBeLessThan(after.indexOf('"text":"answered"'));
      // A revived session being watched counts its viewer.
      expect(revived.viewers()).toBe(1);

      revived.emitter.emit("event", written);
      revived.emitter.emit("event", { ...written, seq: written.seq + 1, payload: { text: "next" } });
      const next = await readUntil(reader, (b) => b.includes('"text":"next"'));
      expect(next).not.toContain('"text":"answered"');

      await reader.cancel();
      expect(revived.viewers()).toBe(0);
    } finally {
      forget(id);
    }
  });

  /* AFK-2309: an ended process stays in the live map for a minute, and the page read as live all that while. */
  it("says `detached` once the process it follows errors, and closes where nothing can resume it", async () => {
    const id = await seeded(1);
    const live = pretend(id);
    live.arrive();
    try {
      const reader = await open(id);
      await readUntil(reader, (b) => b.includes("event: attached"));
      expect(live.viewers()).toBe(1);
      await live.end("error");
      const decoder = new TextDecoder();
      let body = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        body += decoder.decode(value);
      }
      expect(body.indexOf('"status":"error"')).toBeLessThan(body.indexOf("event: detached"));
      expect(body).toContain('"resumable":false');
      expect(live.viewers()).toBe(0);
    } finally {
      forget(id);
    }
  });

  it("says `detached` once the process it follows ends, then `attached` when a revive brings one", async () => {
    const id = await seeded(1);
    await setSessionCliId(id, "cli-1");
    const first = pretend(id);
    first.arrive();
    try {
      const reader = await open(id);
      await readUntil(reader, (b) => b.includes("event: attached"));
      await first.end("ended");
      const ended = await readUntil(reader, (b) => b.includes("event: detached"));
      expect(ended).toContain('"resumable":true');
      expect(first.viewers()).toBe(0);

      const second = pretend(id);
      second.arrive();
      await readUntil(reader, (b) => b.includes("event: attached"));
      expect(second.viewers()).toBe(1);
      await reader.cancel();
    } finally {
      forget(id);
    }
  });

  it("reads a process that has already ended as none, when the page opens within its minute", async () => {
    const id = await seeded(1);
    const gone = pretend(id);
    gone.arrive();
    await gone.end("error");
    try {
      const body = (await frames(id)).map((f) => f.event);
      expect(body).toContain("detached");
      expect(body).not.toContain("attached");
      expect(gone.viewers()).toBe(0);
    } finally {
      forget(id);
    }
  });

  it("stops following once the viewer has gone", async () => {
    const id = await seeded(1);
    await setSessionCliId(id, "cli-1");
    try {
      const reader = await open(id);
      await readUntil(reader, (b) => b.includes("event: detached"));
      await reader.cancel();
      const late = pretend(id);
      late.arrive();
      await new Promise((r) => setTimeout(r, 10));
      expect(late.viewers()).toBe(0);
      expect(late.emitter.listenerCount("event")).toBe(0);
    } finally {
      forget(id);
    }
  });
});

/**
 * A change of owner reaches every open stream of the session at once, its
 * reader frame naming the new owner read afresh, whether or not a process
 * carries it (AFK-13835): the second tab's footer follows without a reconnect,
 * and never goes back to the owner read when the stream opened.
 */
describe("a change of owner, to every open stream", () => {
  const ada = { id: "owner-ada", name: "Ada Fixture" };
  const jo = { id: "owner-jo", name: "Jo Fixture" };

  /** An exploration Ada owns, resting with no process: a message could bring one back. */
  async function idle(): Promise<string> {
    const session = await createSession("product", crypto.randomUUID(), "Resting", undefined, ada);
    await setSessionCliId(session.id, "cli-owner");
    return session.id;
  }

  /** Each frame read so far, as `{ event, data }`. */
  const parsed = (body: string) =>
    body
      .split("\n\n")
      .filter((block) => block.includes("data:"))
      .map((block) => {
        const line = (prefix: string) => block.split("\n").find((l) => l.startsWith(prefix))?.slice(prefix.length);
        return { event: line("event: ") ?? "message", data: JSON.parse(line("data: ")!) as Record<string, unknown> };
      });

  async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, done: (body: string) => boolean) {
    const decoder = new TextDecoder();
    let body = "";
    const quit = setTimeout(() => void reader.cancel(), 5000);
    try {
      while (!done(body)) {
        const { value, done: ended } = await reader.read();
        if (ended) throw new Error(`the stream closed, having sent: ${body}`);
        body += decoder.decode(value);
      }
    } finally {
      clearTimeout(quit);
    }
    return body;
  }

  const open = (id: string) =>
    GET(new Request(`http://x/api/sessions/${id}/stream`, BROWSER), { params: Promise.resolve({ id }) }).then((res) => res.body!.getReader());

  /** What a stream sends after a change it was open for: the transcript's line, and each reader frame's owner. */
  async function heard(reader: ReadableStreamDefaultReader<Uint8Array>) {
    const body = await readUntil(reader, (b) => b.includes("owner_changed") && /event: reader\ndata: [^\n]*owner-jo/.test(b));
    const frames = parsed(body);
    return {
      line: frames.filter((f) => f.data.type === "owner_changed").map((f) => (f.data.payload as { owner: { name: string } }).owner.name),
      readers: frames.filter((f) => f.event === "reader").map((f) => (f.data.owner as { name: string } | null)?.name ?? null),
    };
  }

  it("reaches both tabs of an idle session, each naming the new owner", async () => {
    const id = await idle();
    const tabs = [await open(id), await open(id)];
    for (const tab of tabs) await readUntil(tab, (b) => b.includes("event: detached"));
    await setOwnerOfSession(id, jo, { how: "reassigned", by: ada });
    for (const tab of tabs) expect(await heard(tab)).toEqual({ line: ["Jo Fixture"], readers: ["Jo Fixture"] });
    for (const tab of tabs) await tab.cancel();
  });

  it("reaches a stream opened after the process ended, while it is still kept for its minute", async () => {
    const id = await idle();
    const g = globalThis as { __harnessLiveSessions?: Map<string, unknown> };
    const ended = { emitter: new EventEmitter(), status: "ended", addViewer: () => () => {}, ownerId: ada.id };
    (g.__harnessLiveSessions ??= new Map()).set(id, ended);
    try {
      const tab = await open(id);
      await readUntil(tab, (b) => b.includes("event: detached"));
      await setOwnerOfSession(id, jo, { how: "reassigned", by: ada });
      expect(await heard(tab)).toEqual({ line: ["Jo Fixture"], readers: ["Jo Fixture"] });
      await tab.cancel();
    } finally {
      g.__harnessLiveSessions?.delete(id);
    }
  });

  it("names the owner read afresh when a process says the owner changed", async () => {
    const id = await idle();
    const g = globalThis as { __harnessLiveSessions?: Map<string, unknown>; __harnessLiveArrivals?: EventEmitter };
    const emitter = new EventEmitter();
    (g.__harnessLiveSessions ??= new Map()).set(id, { emitter, status: "idle", addViewer: () => () => {} });
    try {
      const tab = await open(id);
      await readUntil(tab, (b) => b.includes("event: attached"));
      // As a running session's `noteOwnerChange` does: the store's owner, then the event on its emitter.
      await setSessionOwner(id, jo);
      emitter.emit("event", await appendSessionEvent(id, "owner_changed", { owner: jo, how: "reassigned" }));
      expect(await heard(tab)).toEqual({ line: ["Jo Fixture"], readers: ["Jo Fixture"] });
      await tab.cancel();
    } finally {
      g.__harnessLiveSessions?.delete(id);
    }
  });

  it("leaves no listener behind once its tab has closed", async () => {
    const id = await idle();
    const tab = await open(id);
    await readUntil(tab, (b) => b.includes("event: detached"));
    await tab.cancel();
    const table = (globalThis as { __afkStoredEvents?: Map<string, Set<unknown>> }).__afkStoredEvents;
    expect(table?.get(id)?.size ?? 0).toBe(0);
  });
});

/**
 * Opening the stream acts — it counts a viewer and marks a rest read — and an
 * `EventSource` only speaks GET, so the route refuses another site's page
 * itself rather than leaving it to the gate (AFK-842).
 */
describe("another site's page", () => {
  it("is refused before the stream opens, while the board's own page is served", async () => {
    const id = await seeded(1);
    const open = (headers: Record<string, string>) =>
      GET(new Request(`http://127.0.0.1:2350/api/sessions/${id}/stream`, { headers: { host: "127.0.0.1:2350", ...headers } }), {
        params: Promise.resolve({ id }),
      });
    const foreign = await open({ "sec-fetch-site": "cross-site", origin: "https://evil.example" });
    expect(foreign.status).toBe(403);
    const own = await open({ "sec-fetch-site": "same-origin" });
    expect(own.status).toBe(200);
    await new Response(own.body).text();
  });
});
