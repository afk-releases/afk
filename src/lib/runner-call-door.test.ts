import type { CanUseTool } from "@anthropic-ai/claude-agent-sdk";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { POST } from "@/app/api/runner/[id]/call/route";
import { createProduct } from "./store/bound/products";
import { createSession, setSessionRunner } from "./store/bound/sessions";
import { hashToken, linkFor, setAdopter, splitOptions, type RunnerLink } from "./runner-link";
import { PROTOCOL_HEADER, RUNNER_PROTOCOL } from "./runner-protocol";

/**
 * A held call through a door that cuts it (AFK-1115). A session in a cell
 * reaches the hub through the hub's door, which answers 504 to a request
 * held past 60 s, and the runner sends the call again under the same id.
 * The permission card behind the call must be posed once and never dropped,
 * however many times the door cuts. The door here cuts at `CUT_MS`, the
 * same rule at a test's scale.
 */

const CUT_MS = 100;
const servers: http.Server[] = [];

afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
});

function listen(handler: http.RequestListener): Promise<number> {
  const server = http.createServer(handler);
  servers.push(server);
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

/** The server: the real route, with a request's signal aborted when its connection goes, as Next's is. */
function hub(): Promise<number> {
  return listen(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const gone = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) gone.abort();
    });
    const id = req.url!.split("/")[3];
    const reply = await POST(
      new Request(`http://hub${req.url}`, {
        method: "POST",
        headers: req.headers as Record<string, string>,
        body: Buffer.concat(chunks),
        signal: gone.signal,
      }),
      { params: Promise.resolve({ id }) },
    );
    if (res.destroyed) return;
    res.writeHead(reply.status, { "content-type": "application/json" });
    res.end(await reply.text());
  });
}

/** The door: passes a request on, and answers 504 and drops it once it has been held `CUT_MS`. */
function door(upstream: number): Promise<number> {
  return listen((req, res) => {
    const out = http.request({ host: "127.0.0.1", port: upstream, path: req.url, method: req.method, headers: req.headers }, (up) => {
      clearTimeout(cut);
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    });
    out.on("error", () => {});
    const cut = setTimeout(() => {
      out.destroy();
      res.writeHead(504).end("gateway timeout");
    }, CUT_MS);
    req.pipe(out);
  });
}

/** The runner's half: one call under one id, sent again on any 5xx, as `untilServer` does. */
async function untilAnswered(port: number, sessionId: string, call: unknown): Promise<{ result: unknown; tries: number }> {
  const body = JSON.stringify(call);
  for (let tries = 1; ; tries++) {
    const reply = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path: `/api/runner/${sessionId}/call`,
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer tok", [PROTOCOL_HEADER]: String(RUNNER_PROTOCOL) },
        },
        (res) => {
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
        },
      );
      req.on("error", reject);
      req.end(body);
    });
    if (reply.status >= 200 && reply.status < 300) return { result: (JSON.parse(reply.body) as { result: unknown }).result, tries };
    if (reply.status < 500) throw new Error(`refused: ${reply.status} ${reply.body}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function linked(): Promise<RunnerLink> {
  const product = await createProduct(`Door ${Math.random()}`);
  const row = await createSession("product", product.id, "a held call");
  await setSessionRunner(row.id, hashToken("tok"));
  setAdopter(async () => true);
  const hello = { protocol: RUNNER_PROTOCOL, pid: process.pid, cliPid: null, port: 1, seq: 0, busy: true };
  return (await linkFor(row.id, "tok", hello))!;
}

describe("a held call through a door that cuts it (AFK-1115)", () => {
  it("poses its card once, keeps it open across the cuts, and answers the resend", async () => {
    const link = await linked();
    let posed = 0;
    let dropped = 0;
    let answer!: (a: unknown) => void;
    link.bind(
      splitOptions({
        canUseTool: (async (_tool, input, { signal }) => {
          posed++;
          signal.addEventListener("abort", () => dropped++);
          return await new Promise((r) => (answer = r)).then(() => ({ behavior: "allow" as const, updatedInput: input }));
        }) satisfies CanUseTool,
      }).callbacks,
    );
    const port = await door(await hub());

    const held = untilAnswered(port, link.sessionId, { id: "c1", kind: "canUseTool", toolName: "Bash", input: { command: "ls" } });
    await new Promise((r) => setTimeout(r, CUT_MS * 3.5));
    answer(true);
    const { result, tries } = await held;

    expect(tries).toBeGreaterThan(2);
    expect(result).toEqual({ behavior: "allow", updatedInput: { command: "ls" } });
    expect(posed).toBe(1);
    expect(dropped).toBe(0);
    await link.retire();
  });

  it("answers a resend that arrives after the answer was given, without posing again", async () => {
    const link = await linked();
    let posed = 0;
    link.bind(splitOptions({ canUseTool: (async (_t, input) => (posed++, { behavior: "allow" as const, updatedInput: input })) satisfies CanUseTool }).callbacks);
    const call = { id: "c2", kind: "canUseTool" as const, toolName: "Bash", input: {} };

    expect(await link.call(call)).toEqual({ behavior: "allow", updatedInput: {} });
    expect(await link.call(call)).toEqual({ behavior: "allow", updatedInput: {} });
    expect(posed).toBe(1);
    await link.retire();
  });

  it("drops the card on the runner's cancel, and on the link retiring", async () => {
    const link = await linked();
    const dropped: string[] = [];
    link.bind(
      splitOptions({
        canUseTool: (async (tool, _input, { signal }) =>
          await new Promise<{ behavior: "deny"; message: string }>((resolve) =>
            signal.addEventListener("abort", () => {
              dropped.push(tool);
              resolve({ behavior: "deny" as const, message: "dropped" });
            }),
          )) satisfies CanUseTool,
      }).callbacks,
    );

    const cancelled = link.call({ id: "c3", kind: "canUseTool", toolName: "Edit", input: {} });
    const retired = link.call({ id: "c4", kind: "canUseTool", toolName: "Write", input: {} });
    await new Promise((r) => setTimeout(r, 10));
    await link.call({ id: "c3", kind: "cancel" });
    await cancelled;
    expect(dropped).toEqual(["Edit"]);
    await link.retire();
    await retired;
    expect(dropped).toEqual(["Edit", "Write"]);
  });
});
