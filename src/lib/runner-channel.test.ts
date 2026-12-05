import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as call from "@/app/api/runner/[id]/call/route";
import * as events from "@/app/api/runner/[id]/events/route";
import * as hello from "@/app/api/runner/[id]/hello/route";
import * as inbox from "@/app/api/runner/[id]/inbox/route";
import * as mcp from "@/app/api/runner/[id]/mcp/[name]/route";
import * as memory from "@/app/api/runner/[id]/memory/route";
import { createProduct } from "./store/bound/products";
import { createSession, setSessionRunner } from "./store/bound/sessions";
import { serve } from "./docs-mcp";
import { handOverCalls, hashToken, liveLink, LOSSES_MAX, lostTwice, PULL_SILENT_MS, setAdopter, splitOptions, wirePodHello, type RunnerLink } from "./runner-link";
import { notePodPages } from "./screens";
import { offerPodSockets } from "./simulators";
import http from "node:http";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import { writeAfkToolConfig } from "./cli-secret-files";
import { connection } from "./store/bound/connection";
import { away, callerOf, CallerGone, GaveUp, httpWire, NEVER_HEARD_MS, OUTBOX_GATHER_MS, OUTBOX_WAIT_MS, ServerChannel, type Wire, type WireReply } from "./runner-channel";
import { CALL_ID_HEADER, clientCall, HELLO_MS, portRefuses, PROTOCOL_HEADER, RUNNER_PROTOCOL, TOOLS_HEADER, VIA_COMMAND, VIA_HEADER, type RunnerHello } from "./runner-protocol";
import { beforeCli } from "./runner-start";
import { defTool } from "./harness-tool";

/**
 * The wire's contract (AFK-1094): the runner's half (`runner-channel.ts`,
 * which `runner/runner.mts` is wiring around), the server's
 * `/api/runner/[id]/*` route handlers and `RunnerLink`, in one process. The
 * routes are called as Next calls them, through a {@link door} that cuts a
 * request held past 60 s with a 504, as the hub's door does in front of a
 * cell's runners (`deploy/hub/chart/templates/door.yaml`).
 */

type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;

// What `session-wire.ts` sets at boot (AFK-5217): the simulators and the screens themselves.
wirePodHello({ offerSockets: offerPodSockets, notePages: notePodPages });

/** The server's runner routes, called in-process: what a runner's HTTP would reach. */
function routes(token: string): Wire & { sent: { path: string; status: number }[] } {
  const sent: { path: string; status: number }[] = [];
  return {
    sent,
    async request(method, path, body, headers = {}) {
      const url = new URL(path, "http://hub");
      const m = /^\/api\/runner\/([^/]+)\/([^/]+)(?:\/([^/]+))?$/.exec(url.pathname);
      if (!m) throw Object.assign(new Error(`no route ${path}`), { code: "ECONNREFUSED" });
      const [, id, route, name] = m;
      const table: Record<string, Record<string, Handler>> = {
        call: call as never,
        events: events as never,
        hello: hello as never,
        inbox: inbox as never,
        memory: memory as never,
        mcp: mcp as never,
      };
      const handler = table[route]?.[method];
      if (!handler) return { status: 404, body: "" };
      const req = new Request(url, {
        method,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
          [PROTOCOL_HEADER]: String(RUNNER_PROTOCOL),
          ...headers,
        },
        body: method === "GET" ? undefined : (body as BodyInit),
      });
      const res = await handler(req, { params: Promise.resolve({ id, ...(name ? { name: decodeURIComponent(name) } : {}) }) });
      sent.push({ path: url.pathname, status: res.status });
      return { status: res.status, body: await res.text(), tools: res.headers.get(TOOLS_HEADER) ?? undefined };
    },
  };
}

/** A door in front of the wire: a request held past `ms` is answered 504, and what it started runs on, as behind Envoy. */
function door(wire: Wire, ms: number): Wire & { cuts: () => number } {
  let cuts = 0;
  return {
    cuts: () => cuts,
    request(method, path, body, headers) {
      return new Promise<WireReply>((resolve, reject) => {
        const timer = setTimeout(() => {
          cuts++;
          resolve({ status: 504, body: "upstream request timeout" });
        }, ms);
        wire.request(method, path, body, headers).then(
          (reply) => {
            clearTimeout(timer);
            resolve(reply);
          },
          (e) => {
            clearTimeout(timer);
            reject(e);
          },
        );
      });
    },
  };
}

const AFK_TOOL = path.resolve(import.meta.dirname, "../../runner/afk-tool.mjs");

const DIALLED: RunnerHello = { protocol: RUNNER_PROTOCOL, pid: process.pid, cliPid: null, port: 1, seq: 0, busy: true };

/** A session whose runner holds `token`, and a server that adopts it from its hello with these options' callbacks. */
async function adoptable(token: string, options: Parameters<typeof splitOptions>[0] = {}) {
  const product = await createProduct(`Channel ${Math.random()}`);
  const row = await createSession("product", product.id, "a channel check");
  await setSessionRunner(row.id, hashToken(token));
  setAdopter(async (_id, link) => {
    link.bind(splitOptions(options).callbacks);
    return true;
  });
  return row.id;
}

const links: RunnerLink[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const link of links.splice(0)) await link.retire().catch(() => {});
});

async function adopted(channel: ServerChannel, sessionId: string, body: RunnerHello = DIALLED): Promise<RunnerLink> {
  expect(await channel.hello(body)).toEqual({ tools: expect.anything() });
  const link = liveLink(sessionId)!;
  expect(link).toBeDefined();
  links.push(link);
  return link;
}

/** Time passes under fake timers, a second at a time, so each request the channel makes runs between. */
async function pass(ms: number) {
  for (let t = 0; t < ms; t += 1_000) await vi.advanceTimersByTimeAsync(Math.min(1_000, ms - t));
}

describe("a call held across the door's 60 s cut", () => {
  it("poses a permission card once, and answers the resend that is waiting when it comes", async () => {
    let posed = 0;
    let decide!: () => void;
    const decided = new Promise<void>((r) => (decide = r));
    const id = await adoptable("tok", {
      canUseTool: async (_name, input) => {
        posed++;
        await decided;
        return { behavior: "allow", updatedInput: input };
      },
    });
    const wire = door(routes("tok"), 60_000);
    const channel = new ServerChannel(wire, id);
    await adopted(channel, id);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const answer = channel.call({ kind: "canUseTool", toolName: "Bash", input: { command: "ls" } });
    await pass(150_000);
    expect(wire.cuts()).toBe(2);
    decide();
    await pass(1_000);
    expect(await answer).toEqual({ behavior: "allow", updatedInput: { command: "ls" } });
    expect(posed).toBe(1);
  });

  it("runs a tool call once, whose answer reaches the CLI after two cuts", async () => {
    let runs = 0;
    let finish!: () => void;
    const finished = new Promise<void>((r) => (finish = r));
    const slow = defTool("wait_for_card", "Waits on a card.", {}, async () => {
      runs++;
      await finished;
      return "answered";
    });
    const id = await adoptable("tok", { mcpServers: { harness: await serve([slow], "harness") } });
    const wire = door(routes("tok"), 60_000);
    const channel = new ServerChannel(wire, id);
    await adopted(channel, id);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const message = { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "wait_for_card", arguments: {} } };
    const reply = channel.mcp("harness", JSON.stringify(message));
    await pass(130_000);
    expect(wire.cuts()).toBe(2);
    finish();
    await pass(1_000);
    const answered = await reply;
    expect(answered.status).toBe(200);
    expect(answered.tools).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.parse(answered.body)).toMatchObject({ id: 3, result: { content: [{ type: "text", text: "answered" }] } });
    expect(runs).toBe(1);
  });
});

describe("the outbox through the routes", () => {
  it("is applied in order and dropped only once the session has taken it", async () => {
    const id = await adoptable("tok");
    const channel = new ServerChannel(routes("tok"), id);
    const link = await adopted(channel, id);
    const taken = link[Symbol.asyncIterator]();
    for (const type of ["a", "b", "c"]) channel.send({ message: { type } });
    void channel.deliver();
    expect(channel.pending).toBe(3);
    for (const type of ["a", "b", "c"]) expect((await taken.next()).value).toEqual({ type });
    // Pulled again, so the last one is taken, and acknowledged.
    void taken.next();
    await channel.drained();
    expect(channel.acked).toBe(3);
    expect(channel.pending).toBe(0);
  });

  it("returns once a server sends the runner away", async () => {
    const id = await adoptable("tok");
    const channel = new ServerChannel(routes("not the session's"), id);
    channel.send({ message: { type: "a" } });
    await channel.deliver();
    expect(channel.pending).toBe(1);
  });
});

/** A wire whose events route refuses a body past `cap` characters with a 413, as the route does past RUNNER_EVENTS_MAX (AFK-4077). */
function capped(wire: Wire, cap: number): Wire & { batches: { events: number; status: number }[] } {
  const batches: { events: number; status: number }[] = [];
  return {
    batches,
    async request(method, path, body, headers) {
      if (!path.endsWith("/events")) return wire.request(method, path, body, headers);
      const events = (JSON.parse(String(body)) as { events: unknown[] }).events.length;
      const reply = String(body).length > cap ? { status: 413, body: "too large" } : await wire.request(method, path, body, headers);
      batches.push({ events, status: reply.status });
      return reply;
    },
  };
}

describe("an events batch refused as too large (AFK-8117)", () => {
  it("is halved until the server takes it, and the size grows back once it does", async () => {
    const id = await adoptable("tok");
    const wire = capped(routes("tok"), 400);
    const channel = new ServerChannel(wire, id);
    const link = await adopted(channel, id);
    const taken = link[Symbol.asyncIterator]();
    const types = ["a", "b", "c", "d", "e", "f", "g", "h"];
    for (const type of types) channel.send({ message: { type, pad: "x".repeat(60) } });
    void channel.deliver();
    for (const type of types) expect(((await taken.next()).value as { type: string }).type).toBe(type);
    void taken.next();
    await channel.drained();
    expect(channel.acked).toBe(8);
    // 8 refused, 4 refused, 2 taken; then 4 refused, 2 taken, and so on.
    expect(wire.batches.slice(0, 3)).toEqual([
      { events: 8, status: 413 },
      { events: 4, status: 413 },
      { events: 2, status: 200 },
    ]);
    expect(wire.batches.filter((b) => b.status === 200).every((b) => b.events <= 2)).toBe(true);
    expect(wire.batches.filter((b) => b.status === 200).reduce((n, b) => n + b.events, 0)).toBe(8);
  });

  it("drops one event refused alone, saying so, and the server moves past it", async () => {
    const id = await adoptable("tok");
    const wire = capped(routes("tok"), 1_000);
    const channel = new ServerChannel(wire, id);
    const link = await adopted(channel, id);
    const taken = link[Symbol.asyncIterator]();
    channel.send({ message: { type: "a" } });
    channel.send({ message: { type: "huge", pad: "x".repeat(2_000) } });
    channel.send({ message: { type: "c" } });
    const log = vi.fn();
    void channel.deliver(log);
    expect(((await taken.next()).value as { type: string }).type).toBe("a");
    expect(((await taken.next()).value as { type: string }).type).toBe("c");
    void taken.next();
    await channel.drained();
    expect(channel.acked).toBe(3);
    expect(channel.pending).toBe(0);
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0][0]).toMatch(/^dropping event 2: the server refused it alone as too large \(\d+ characters\)$/);
    // Halved to a, grown back to the huge one and c, halved to it alone, dropped, and never sent again.
    expect(wire.batches).toEqual([
      { events: 3, status: 413 },
      { events: 2, status: 413 },
      { events: 1, status: 200 },
      { events: 2, status: 413 },
      { events: 1, status: 413 },
      { events: 1, status: 200 },
    ]);
  });

  it("holds a count sent after a lone entry is dropped for at most OUTBOX_WAIT_MS (AFK-12558)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const posted: number[][] = [];
    const wire: Wire = {
      async request(_method, _path, body) {
        if (String(body).length > 2_000) return { status: 413, body: "too large" };
        const seqs = (JSON.parse(String(body)) as { events: { seq: number }[] }).events.map((e) => e.seq);
        posted.push(seqs);
        return { status: 200, body: JSON.stringify({ acked: Math.max(...seqs) }) };
      },
    };
    const channel = new ServerChannel(wire, "s");
    void channel.deliver();
    channel.send({ message: { type: "assistant", pad: "x".repeat(5_000) } });
    await vi.advanceTimersByTimeAsync(OUTBOX_GATHER_MS);
    // Dropped alone, so the outbox is empty again; a count sent now waits as any other.
    channel.send({ message: { type: "system", subtype: "thinking_tokens", estimated_tokens: 50 } });
    await vi.advanceTimersByTimeAsync(OUTBOX_WAIT_MS + OUTBOX_GATHER_MS);
    expect(posted).toEqual([[2]]);
  });
});

describe("hello", () => {
  it("is told to leave by a server that does not know it", async () => {
    const id = await adoptable("tok");
    expect(await new ServerChannel(routes("someone else's"), id).hello(DIALLED)).toEqual({ leave: "the server no longer knows this runner" });
  });

  it("leaves once no server has taken one for two minutes from its start", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const nobody: Wire = {
      request: async () => {
        throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      },
    };
    const channel = new ServerChannel(nobody, "s");
    expect(await channel.hello(DIALLED)).toEqual({});
    vi.setSystemTime(Date.now() + NEVER_HEARD_MS + 1_000);
    expect((await channel.hello(DIALLED)).leave).toMatch(/no server has taken a hello for 2 minutes/);
  });

  it("takes a refused connection for a server away, not one that said no", () => {
    expect(away(Object.assign(new Error("x"), { code: "ECONNRESET" }))).toBe(true);
    expect(away(new Error("x"))).toBe(false);
  });
});

describe("a pulling runner's inbox through the routes", () => {
  it("takes what the server asks and answers it on the next poll", async () => {
    const id = await adoptable("tok");
    const channel = new ServerChannel(door(routes("tok"), 60_000), id);
    const link = await adopted(channel, id, { ...DIALLED, pid: 7, port: 41000, pull: true });
    expect(link.pull).toBe(true);
    const asked: string[] = [];
    let going = false;
    const pulling = channel.pull(async (route, body) => {
      asked.push(route);
      return route === "/control" ? { result: (body as { method: string }).method } : {};
    }, () => going);
    expect(await link.supportedModels()).toBe("supportedModels");
    expect(asked).toContain("/control");
    going = true;
    await link.retire();
    expect(await pulling).toBe("going");
  });

  it("delivers a person's message and a control through the inbox, the only way they reach a pulling runner (AFK-7480)", async () => {
    const id = await adoptable("tok");
    const channel = new ServerChannel(door(routes("tok"), 60_000), id);
    const link = await adopted(channel, id, { ...DIALLED, pid: 7, port: 41000, pull: true });
    const asked: { route: string; body: unknown }[] = [];
    let going = false;
    const pulling = channel.pull(async (route, body) => {
      asked.push({ route, body });
      return route === "/control" ? { result: null } : {};
    }, () => going);
    const message = { type: "user", message: { role: "user", content: "hello" }, parent_tool_use_id: null, session_id: "" };
    await link.forward((async function* () {
      yield message as never;
    })());
    await link.setModel("opus");
    expect(asked).toContainEqual({ route: "/input", body: { message } });
    expect(asked).toContainEqual({ route: "/input", body: { end: true } });
    expect(asked).toContainEqual({ route: "/control", body: { method: "setModel", args: ["opus"] } });
    going = true;
    await link.retire();
    expect(await pulling).toBe("going");
  });

  it("is refused on a pulling runner's port, which any process in the pod can reach, and taken on a dialled one's (AFK-7480)", () => {
    for (const route of ["/input", "/control"]) {
      expect(portRefuses(route, true)).toBe(true);
      expect(portRefuses(route, false)).toBe(false);
    }
    expect(portRefuses("/mcp/harness", true)).toBe(false);
  });
});

describe("a pulling runner between its hello and its CLI (AFK-4626)", () => {
  it("is heard throughout a step held past the hub's patience, which its hellos would be lost to were the step synchronous", async () => {
    const id = await adoptable("tok");
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const inner = routes("tok");
    // Its memory exchange held, as a slow hub or a large folder would hold it.
    const wire: Wire = {
      async request(method, route, body, headers) {
        if (route.endsWith("/memory")) {
          await held;
          return { status: 200, body: JSON.stringify({ files: [], names: [], version: null }) };
        }
        return inner.request(method, route, body, headers);
      },
    };
    const channel = new ServerChannel(wire, id);
    const pulling = { ...DIALLED, pull: true };
    const link = await adopted(channel, id, pulling);
    const checkAlive = () => (link as unknown as { checkAlive(): void }).checkAlive();
    const dir = mkdtempSync(path.join(tmpdir(), "afk-before-cli-"));
    try {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
      // The runner's own hello timer, on the same event loop as the step.
      const saying: Promise<unknown>[] = [];
      const helloTimer = setInterval(() => saying.push(channel.hello(pulling)), HELLO_MS);
      const step = async (ms: number) => {
        for (let t = 0; t < ms; t += 1_000) {
          await vi.advanceTimersByTimeAsync(1_000);
          await Promise.all(saying.splice(0));
          checkAlive();
        }
      };
      let done = false;
      const started = beforeCli({ options: { settings: { autoMemoryDirectory: dir } }, channel, keepsTranscript: false, configDir: dir, log: () => {} }).then(() => (done = true));
      await step(PULL_SILENT_MS + 30_000);
      expect(done).toBe(false);
      expect(link.died).toBe(false);
      release();
      await started;
      // The same silence with no hello is a death: what a synchronous step did.
      clearInterval(helloTimer);
      await step(PULL_SILENT_MS + 2_000);
      expect(link.died).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a runner's memory exchanges refused (AFK-3937)", () => {
  it("hands the spell to onTrouble once, with the status and the reply, and its end once the route answers", async () => {
    const id = await adoptable("tok");
    const inner = routes("tok");
    let refusing = true;
    const wire: Wire = {
      async request(method, route, body, headers) {
        if (refusing && route.endsWith("/memory")) return { status: 400, body: JSON.stringify({ error: "expected a memory exchange" }) };
        return inner.request(method, route, body, headers);
      },
    };
    const channel = new ServerChannel(wire, id);
    await adopted(channel, id);
    const dir = mkdtempSync(path.join(tmpdir(), "afk-before-cli-"));
    try {
      const troubles: { state: string; error: string; failures: number }[] = [];
      const { sync } = await beforeCli({ options: { settings: { autoMemoryDirectory: dir } }, channel, keepsTranscript: false, configDir: dir, log: () => {}, onTrouble: (t) => troubles.push(t) });
      await sync!.sync({ force: true }).catch(() => {});
      expect(troubles).toEqual([
        expect.objectContaining({ state: "failing", failures: 1, error: `the server refused /api/runner/${id}/memory: 400 {"error":"expected a memory exchange"}` }),
      ]);
      refusing = false;
      await sync!.sync({ force: true });
      expect(troubles).toHaveLength(2);
      expect(troubles[1]).toMatchObject({ state: "recovered", failures: 2 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * Protocol 1 as runners from earlier releases speak it, byte for byte, when
 * a server adopts them: the first runner's (AFK-659, 1fd9b14), whose hello
 * has no `pull` and whose memory exchange (from AFK-657, before AFK-726)
 * names no `since`. A runner keeps the code it started with until its
 * session ends, so a server answers these for as long as it says it speaks
 * protocol 1.
 */
describe("a runner from an earlier release, adopted", () => {
  it("is asked to say hello first, adopted from it, and answered on every route it used", async () => {
    const bump = defTool("bump", "Counts.", {}, async () => "bumped");
    const hook = async () => ({ continue: true, hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "allow" as const } });
    const id = await adoptable("tok", {
      mcpServers: { harness: await serve([bump], "harness") },
      hooks: { PreToolUse: [{ matcher: "^Bash$", hooks: [hook] }] },
    });
    const wire = routes("tok");
    const post = (route: string, body: unknown, headers: Record<string, string> = {}) =>
      wire.request("POST", `/api/runner/${id}/${route}`, JSON.stringify(body), headers);

    // Its outbox before its hello: waited out, as `until` waits a 409 out.
    expect((await post("events", { events: [{ seq: 1, message: { type: "system", subtype: "init" } }] })).status).toBe(409);

    const first = await post("hello", { protocol: 1, pid: process.pid, cliPid: null, port: 1, seq: 1, busy: true });
    expect(first.status).toBe(200);
    expect(JSON.parse(first.body)).toMatchObject({ ok: true, tools: { harness: expect.any(String) } });
    const link = liveLink(id)!;
    links.push(link);
    expect(link.pull).toBe(false);

    const taken = link[Symbol.asyncIterator]();
    const batch = post("events", { events: [{ seq: 1, message: { type: "system", subtype: "init" } }] });
    expect((await taken.next()).value).toEqual({ type: "system", subtype: "init" });

    const hooked = await post("call", { id: "c1", kind: "hook", key: "PreToolUse|^Bash$|0|0", input: {}, toolUseId: "t1" });
    expect(JSON.parse(hooked.body)).toMatchObject({ result: { hookSpecificOutput: { permissionDecision: "allow" } } });

    const tool = await post(
      "mcp/harness",
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "bump", arguments: {} } },
      { [CALL_ID_HEADER]: "m1" },
    );
    expect(JSON.parse(tool.body)).toMatchObject({ result: { content: [{ type: "text", text: "bumped" }] } });

    const files = await post("memory", { put: [], delete: [] });
    expect(files.status).toBe(200);

    // Its end, with nothing reaped: the shape before AFK-776's `reaped`.
    const end = post("events", { events: [{ seq: 2, end: {} }] });
    expect((await taken.next()).done).toBe(true);
    expect(JSON.parse((await batch).body)).toEqual({ acked: 1, watched: false });
    expect(JSON.parse((await end).body)).toEqual({ acked: 2, watched: false });
  });
});

/* AFK-3937: a memory exchange the server doesn't answer is given up on at its
   cap, and destroyed there, so it can never land after one sent since and put
   an older file back over a newer one. */
describe("a call given up on at its deadline (AFK-3937)", () => {
  it("destroys the request in flight and never retries it, so the later put stands", async () => {
    const store = new Map<string, string>();
    const seen: string[] = [];
    let holdFirst = true;
    // A server that writes each put only as it answers, as a handler stalled
    // before its write would, and writes nothing for a request whose client
    // has gone.
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { put: { name: string; content: string }[] };
        seen.push(body.put[0].content);
        const answer = () => {
          if (res.destroyed || req.socket.destroyed) return;
          for (const f of body.put) store.set(f.name, f.content);
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ files: [] }));
        };
        if (holdFirst) {
          holdFirst = false;
          setTimeout(answer, 400);
        } else answer();
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const port = (server.address() as { port: number }).port;
      const channel = new ServerChannel(httpWire(new URL(`http://127.0.0.1:${port}`), "token"), "s");
      const put = (content: string) => ({ put: [{ name: "a.md", content }], delete: [], since: null });

      const started = Date.now();
      const old = channel.until("memory", put("older"), {}, { giveUpMs: 100 });
      await expect(old).rejects.toBeInstanceOf(GaveUp);
      await expect(old).rejects.toThrow(/did not answer \/api\/runner\/s\/memory within 0.1 s/);
      expect(Date.now() - started).toBeLessThan(350);

      await channel.until("memory", put("newer"), {}, { giveUpMs: 1_000 });
      // Past the held answer's time: the request given up on wrote nothing, and was sent once.
      await new Promise((r) => setTimeout(r, 500));
      expect(store.get("a.md")).toBe("newer");
      expect(seen).toEqual(["older", "newer"]);
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });

  it("gives up while waiting out a server that is away, and sends no retry after", async () => {
    let posts = 0;
    const wire: Wire = {
      request: async () => {
        posts++;
        return { status: 503, body: "booting" };
      },
    };
    // A schedule of the test's own retries within the deadline (AFK-11633); until()'s loop, the only
    // thing that posts again, has ended once it throws.
    const channel = new ServerChannel(wire, "s", { retry: { firstMs: 10, capMs: 20 } });
    await expect(channel.until("memory", {}, {}, { giveUpMs: 150 })).rejects.toBeInstanceOf(GaveUp);
    const sent = posts;
    await new Promise((r) => setImmediate(r));
    expect(posts).toBe(sent);
    expect(sent).toBeGreaterThan(1);
  });

  it("says what a 2xx that isn't JSON began with, beside its status", async () => {
    const wire: Wire = { request: async () => ({ status: 200, body: "<html>sign in</html>" }) };
    await expect(new ServerChannel(wire, "s").until("memory", {})).rejects.toThrow(/answered \/api\/runner\/s\/memory with 200 and a body that is not JSON: <html>sign in<\/html>/);
  });
});


describe("a call through afk-tool, from the runner's loopback to the hub (AFK-7502)", () => {
  /**
   * The runner's `proxyMcp` as it reads a request (`runner/runner.mts`): the
   * client's call id where it sent one and its mark passed on, else an id of
   * its own. `drop` cuts the connection once the hub has answered, as a
   * runner that answered into a dead socket would.
   */
  async function loopbackOf(channel: ServerChannel, drop: { next: number }) {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", async () => {
        const client = clientCall(req.headers);
        const reply = await channel.mcp("harness", Buffer.concat(chunks).toString("utf8"), { id: client.callId ?? randomUUID(), passed: client.passed });
        if (drop.next > 0) {
          drop.next--;
          return void req.socket.destroy();
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`event: message\ndata: ${reply.body}\n\n`);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return server;
  }

  /** The hub's routes, keeping the headers each `mcp` request carried. */
  function heard(token: string) {
    const wire = routes(token);
    const headers: Record<string, string>[] = [];
    return {
      headers,
      wire: { request: (method, p, body, h = {}) => (p.includes("/mcp/") && headers.push({ ...h }), wire.request(method, p, body, h)) } as Wire,
    };
  }

  async function runOnce() {
    let runs = 0;
    const counted = defTool("read_todo", "Read one todo.", { todo_id: z.string() }, async ({ todo_id }) => {
      runs++;
      return `{"ref":"${todo_id}"}`;
    });
    const id = await adoptable("tok", { mcpServers: { harness: await serve([counted], "harness") } });
    const { wire, headers } = heard("tok");
    const channel = new ServerChannel(wire, id);
    await adopted(channel, id);
    return { id, channel, headers, runs: () => runs };
  }

  const rows = async (sessionId: string) =>
    ((await connection.db.prepare("SELECT count(*) AS n FROM runner_calls WHERE session_id = ?").get(sessionId)) as { n: number | string }).n;

  /** `afk-tool` against that loopback, as a session's shell runs it. */
  function afkTool(port: number, args: string[], stdin: string): Promise<{ code: number; stdout: string; stderr: string }> {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-tool-hub-"));
    const file = path.join(dir, "runner.afk-tool.json");
    writeAfkToolConfig(file, port, "tok");
    return new Promise((resolve) => {
      const child = spawn(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", AFK_TOOL, ...args], { env: { PATH: process.env.PATH ?? "", AFK_TOOL_CONFIG: file } as Record<string, string> as NodeJS.ProcessEnv });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
      child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
      child.on("close", (code) => {
        rmSync(dir, { recursive: true, force: true });
        resolve({ code: code ?? -1, stdout, stderr });
      });
      child.stdin.end(stdin);
    });
  }

  it("runs a call retried after a transport error once, recorded once in runner_calls, with its id and mark reaching the hub", async () => {
    const { id, channel, headers, runs } = await runOnce();
    const server = await loopbackOf(channel, { next: 1 });
    try {
      const r = await afkTool((server.address() as AddressInfo).port, ["read_todo"], '{"todo_id":"AFK-7502"}');
      expect(r).toMatchObject({ code: 0, stdout: '{"ref":"AFK-7502"}\n' });
    } finally {
      server.close();
    }
    expect(runs()).toBe(1);
    expect(Number(await rows(id))).toBe(1);
    expect(headers).toHaveLength(2);
    expect(headers[0][CALL_ID_HEADER]).toMatch(/^[0-9a-f-]{36}$/);
    expect(headers[1]).toEqual(headers[0]);
    expect(headers[0][VIA_HEADER]).toBe(VIA_COMMAND);
  });

  it("leaves a call from the CLI's own MCP client as it was: an id of the runner's own, and no mark", async () => {
    const { id, channel, headers, runs } = await runOnce();
    const server = await loopbackOf(channel, { next: 0 });
    try {
      const port = (server.address() as AddressInfo).port;
      for (const n of [1, 2]) {
        const reply = await fetch(`http://127.0.0.1:${port}/mcp/harness`, {
          method: "POST",
          headers: { authorization: "Bearer tok", "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: n, method: "tools/call", params: { name: "read_todo", arguments: { todo_id: `AFK-${n}` } } }),
        });
        expect(await reply.text()).toContain(`{\\"ref\\":\\"AFK-${n}\\"}`);
      }
    } finally {
      server.close();
    }
    expect(runs()).toBe(2);
    expect(Number(await rows(id))).toBe(2);
    expect(headers.map((h) => Object.keys(h))).toEqual([[CALL_ID_HEADER], [CALL_ID_HEADER]]);
    expect(headers[0][CALL_ID_HEADER]).not.toBe(headers[1][CALL_ID_HEADER]);
  });
});

describe("a tool call whose caller has gone (AFK-11490)", () => {
  /** The runner's `proxyMcp` as it holds a call: its caller is the CLI's request, which `callerOf` watches. */
  async function proxied(channel: ServerChannel, outcome: { error?: unknown }) {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": held\n\n");
        channel.mcp("harness", Buffer.concat(chunks).toString("utf8"), { id: "the-call", caller: callerOf(res) }).then(
          (reply) => res.end(`event: message\ndata: ${reply.body}\n\n`),
          (e) => (outcome.error = e),
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return server;
  }

  /** The CLI's request for a call: it hangs up once `hangUp` is called. */
  function cliCall(port: number) {
    const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/mcp/harness", headers: { "content-type": "application/json" } });
    req.on("error", () => {});
    const answered = new Promise<void>((r) => req.on("response", () => r()));
    req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_session", arguments: {} } }));
    return { answered, hangUp: () => req.destroy() };
  }

  /** A retry schedule of the test's own, so the cases meet several retries in milliseconds (AFK-11633). */
  const QUICK = { retry: { firstMs: 10, capMs: 20 } };

  it("sends it no more once the CLI's request closes while the server is away", async () => {
    const posts: number[] = [];
    // A server that is never there to take it, as between leaders.
    const wire: Wire = { request: async () => (posts.push(Date.now()), { status: 503, body: "no leader" }) };
    const outcome: { error?: unknown } = {};
    const server = await proxied(new ServerChannel(wire, "s1", QUICK), outcome);
    try {
      const call = cliCall((server.address() as AddressInfo).port);
      await call.answered;
      await vi.waitFor(() => expect(posts.length).toBeGreaterThanOrEqual(2));
      call.hangUp();
      // mcp()'s own loop is what would post again, and it ends by throwing CallerGone.
      await vi.waitFor(() => expect(outcome.error).toBeInstanceOf(CallerGone));
      const sent = posts.length;
      await new Promise((r) => setImmediate(r));
      expect(posts.length).toBe(sent);
    } finally {
      server.close();
    }
  });

  it("destroys the post in flight once the CLI's request closes, and sends no other", async () => {
    let posts = 0;
    let aborted = false;
    // A server holding the call, as a stalled leader does.
    const wire: Wire = {
      request: (...args: Parameters<Wire["request"]>) =>
        new Promise((_resolve, reject) => {
          const signal = args[4];
          posts++;
          signal?.addEventListener("abort", () => {
            aborted = true;
            reject(Object.assign(new Error("aborted"), { code: "ABORT_ERR" }));
          });
        }),
    };
    const outcome: { error?: unknown } = {};
    const server = await proxied(new ServerChannel(wire, "s1", QUICK), outcome);
    try {
      const call = cliCall((server.address() as AddressInfo).port);
      await call.answered;
      await vi.waitFor(() => expect(posts).toBe(1));
      call.hangUp();
      await vi.waitFor(() => expect(outcome.error).toBeInstanceOf(CallerGone));
      expect(aborted).toBe(true);
      expect(posts).toBe(1);
    } finally {
      server.close();
    }
  });
});

describe("a tool call two servers lost mid-run (AFK-11490)", () => {
  /** A tool that never ends until told, as a call that takes its server down never ends on it. */
  async function stalled() {
    let runs = 0;
    let finish!: () => void;
    const finished = new Promise<void>((r) => (finish = r));
    const tool = defTool("read_session", "Reads a session.", {}, async () => {
      runs++;
      await finished;
      return "the session";
    });
    const id = await adoptable("tok", { mcpServers: { harness: await serve([tool], "harness") } });
    const channel = new ServerChannel(routes("tok"), id, { retry: { firstMs: 10, capMs: 50 } });
    await adopted(channel, id);
    return { id, channel, runs: () => runs, finish };
  }

  const call = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "read_session", arguments: {} } });
  const running = (globalThis as unknown as { __afkRunnerCalls: Map<string, Promise<unknown>> }).__afkRunnerCalls;
  const handed = globalThis as unknown as { __afkRunnerCallsHanded?: boolean };
  const holderOf = async (id: string, callId: string) =>
    ((await connection.db.prepare("SELECT holder, lost FROM runner_calls WHERE session_id = ? AND call_id = ?").get(id, callId)) as { holder: string | null; lost: number | string });

  /**
   * This server dies under the call, and another takes the runner up: what
   * it held in memory goes, and the store still names it as the call's
   * holder, under a name no later server has.
   */
  async function dies(id: string, callId: string, as: string) {
    running.delete(`${id}\0${callId}`);
    await connection.db.prepare("UPDATE runner_calls SET holder = ? WHERE session_id = ? AND call_id = ?").run(as, id, callId);
  }

  /** This server stops by SIGTERM under the call, handing it over, and another takes the runner up. */
  async function rolls(id: string, callId: string) {
    await handOverCalls();
    running.delete(`${id}\0${callId}`);
    handed.__afkRunnerCallsHanded = false;
  }

  /** The runner's post of the call, and whether its server has answered it yet. */
  function post(channel: ServerChannel, callId: string) {
    const sent = { answered: false, reply: channel.mcp("harness", call, { id: callId }) };
    void sent.reply.then(() => (sent.answered = true), () => (sent.answered = true));
    return sent;
  }

  /** A post that reaches the server and starts the tool there, which holds it unanswered: the step an answer would follow (AFK-11633). */
  async function held(channel: ServerChannel, callId: string, runs: () => number) {
    const before = runs();
    const sent = post(channel, callId);
    await vi.waitFor(() => expect(runs()).toBe(before + 1));
    expect(sent.answered).toBe(false);
  }

  it("answers the third start failed, in words an agent reads before it calls again, and never runs it there", async () => {
    vi.stubEnv("AFK_LEADER_LEASE", "1");
    try {
      const { id, channel, runs, finish } = await stalled();
      await held(channel, "lost-call", runs);
      await dies(id, "lost-call", "hub-a/1/dead");
      await held(channel, "lost-call", runs);
      expect(await holderOf(id, "lost-call")).toMatchObject({ lost: 1 });
      await dies(id, "lost-call", "hub-b/1/dead");
      const third = await post(channel, "lost-call").reply;
      expect(runs()).toBe(2);
      expect(third.status).toBe(200);
      const answer = JSON.parse(third.body);
      expect(answer).toMatchObject({ id: 7, result: { isError: true, content: [{ type: "text", text: lostTwice(LOSSES_MAX) }] } });
      expect(answer.result.content[0].text).toMatch(/^afk did not run this call again: 2 of afk's servers stopped while running it/);
      // The same call asked again is answered the same, from the store.
      expect(JSON.parse((await post(channel, "lost-call").reply).body)).toEqual(answer);
      expect(runs()).toBe(2);
      finish();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("is handed over by instrumentation's copy of runner-link though the route's copy started it, so the next server counts no loss (AFK-13186)", async () => {
    vi.stubEnv("AFK_LEADER_LEASE", "1");
    try {
      const { id, channel, runs, finish } = await stalled();
      await held(channel, "copied-call", runs);
      // The routes above loaded this file's copy; instrumentation's stop hook runs in a bundle of its own.
      vi.resetModules();
      const instrumentation = await import("./runner-link");
      expect(instrumentation.handOverCalls).not.toBe(handOverCalls);
      await instrumentation.handOverCalls();
      expect(await holderOf(id, "copied-call")).toEqual({ holder: null, lost: 0 });
      running.delete(`${id}\0copied-call`);
      handed.__afkRunnerCallsHanded = false;
      await held(channel, "copied-call", runs);
      expect(await holderOf(id, "copied-call")).toMatchObject({ lost: 0 });
      finish();
    } finally {
      handed.__afkRunnerCallsHanded = false;
      vi.unstubAllEnvs();
    }
  });

  it("runs the call to its answer after two handovers, as a call waiting on a person outlives the day's deliveries", async () => {
    vi.stubEnv("AFK_LEADER_LEASE", "1");
    try {
      const { id, channel, runs, finish } = await stalled();
      await held(channel, "held-call", runs);
      await rolls(id, "held-call");
      await held(channel, "held-call", runs);
      await rolls(id, "held-call");
      const third = post(channel, "held-call");
      await vi.waitFor(() => expect(runs()).toBe(3));
      expect(await holderOf(id, "held-call")).toMatchObject({ lost: 0 });
      finish();
      const answered = await third.reply;
      expect(JSON.parse(answered.body)).toMatchObject({ id: 7, result: { content: [{ type: "text", text: "the session" }] } });
      expect(runs()).toBe(3);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
