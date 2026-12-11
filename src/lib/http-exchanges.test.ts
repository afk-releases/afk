// AFK-13855. An exchange whose request is JSON-RPC 2.0, as an MCP server
// speaks it over HTTP, reads as its call and what came of it: the row's
// outcome, the server it spoke to, the parts the screen and an opened row
// show, and how long an http-only recording holds it.

import { describe, expect, it } from "vitest";
import { exchangeParts, holdMs, linesOf, previewOf, readJsonRpc, rpcOutcome, rpcServers, streamMessages, type ReadableExchange } from "./http-exchanges";

const json = [{ name: "Content-Type", value: "application/json" }];
const sse = [{ name: "Content-Type", value: "text/event-stream" }];

/** A JSON-RPC exchange with an MCP server: the request's message, and the answer as JSON, an event stream or nothing. */
function rpc(message: object | object[], answer: { body: string | null; headers?: { name: string; value: string }[]; status?: number }, url = "http://localhost:7301/mcp"): ReadableExchange {
  return { url, status: answer.status ?? 200, error: null, request: { headers: json, body: JSON.stringify(message) }, response: { headers: answer.headers ?? json, body: answer.body } };
}
const call = (id: number, method: string, params?: object) => ({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
const result = (id: number, r: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result: r });
const text = (t: string, isError = false) => ({ content: [{ type: "text", text: t }], ...(isError ? { isError } : {}) });
const event = (m: object) => `event: message\ndata: ${JSON.stringify(m)}\n\n`;

const initialize = rpc(call(1, "initialize", { protocolVersion: "2025-06-18" }), { body: result(1, { serverInfo: { name: "orders", version: "0.4.2" }, capabilities: {} }) });
const initialized = rpc({ jsonrpc: "2.0", method: "notifications/initialized" }, { body: null, status: 202 });
const list = rpc(call(2, "tools/list"), { body: result(2, { tools: [{ name: "find_orders" }, { name: "refund_line" }] }) });
const find = rpc(call(3, "tools/call", { name: "find_orders", arguments: { customer: "C-118" } }), { body: result(3, text('{"order":1042,"placed":"2026-12-09","lines":["A","B"],"customer":{"id":"C-118"}}')) });

describe("readJsonRpc (AFK-13855)", () => {
  it("reads a call, its tool and its answer, and nothing from an exchange that isn't JSON-RPC", () => {
    expect(readJsonRpc(find)).toMatchObject({ method: "tools/call", tool: "find_orders", notification: false, batch: null, stream: false, answer: { result: { content: [{ type: "text" }] } } });
    const bodies = ['{"coffee":"flat white"}', '{"jsonrpc":"1.0","method":"x"}', null];
    expect(bodies.map((body) => readJsonRpc({ ...find, request: { headers: json, body } }))).toEqual([null, null, null]);
  });

  it("reads an answer sent as an event stream as its messages: the one whose id is the request's answers, the rest keep their order", () => {
    const progress = { jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } };
    const other = { jsonrpc: "2.0", id: 99, result: { wrong: true } };
    const body = event(progress) + event(other) + `id: 3\ndata: {"jsonrpc":"2.0",\ndata: "id":3,"result":{"ok":true}}\n\n` + "data: not json\n\n";
    const c = readJsonRpc(rpc(call(3, "ping"), { body, headers: sse }))!;
    expect(c).toMatchObject({ stream: true, answer: { result: { ok: true } }, messages: [progress, other, { jsonrpc: "2.0", id: 3, result: { ok: true } }] });
    // A stream with no content type still reads as one, by its lines.
    expect(readJsonRpc(rpc(call(3, "ping"), { body, headers: [] }))!.answer).toEqual({ result: { ok: true } });
    expect(streamMessages("data: [1,2]\r\n\r\ndata: {}\r\n\r\n")).toEqual([1, 2, {}]);
  });

  it("reads a batch, and a notification as no call to answer", () => {
    const batch = readJsonRpc(rpc([call(1, "tools/list"), call(2, "ping")], { body: `[${result(1, {})},${result(2, {})}]` }))!;
    expect(batch.batch).toEqual(["tools/list", "ping"]);
    expect(readJsonRpc(initialized)).toMatchObject({ notification: true, answer: null });
  });

  it("reads a cut or unreadable answer as no answer, and a cut request as no call, without throwing", () => {
    const cut = rpc(call(3, "tools/call", { name: "find_orders" }), { body: result(3, text("x".repeat(100))).slice(0, 40) });
    expect(readJsonRpc(cut)).toMatchObject({ answer: null, messages: [] });
    expect(readJsonRpc({ ...find, request: { headers: json, body: JSON.stringify(call(3, "tools/call")).slice(0, 30) } })).toBeNull();
    expect(readJsonRpc(rpc(call(3, "ping"), { body: "<html>", headers: [{ name: "Content-Type", value: "text/html" }] }))!.answer).toBeNull();
  });
});

describe("a row's outcome (AFK-13855)", () => {
  const outcome = (e: ReadableExchange) => rpcOutcome(readJsonRpc(e)!, e);

  it("words each call as plan part B item 2's table does", () => {
    const words = (e: ReadableExchange) => rpcOutcome(readJsonRpc(e)!, e);
    const cases: [ReadableExchange, string, boolean][] = [
      [initialize, "orders 0.4.2", false],
      [list, "2 tools: find_orders, refund_line", false],
      [rpc(call(2, "tools/list"), { body: result(2, { tools: [{ name: "one" }] }) }), "1 tool: one", false],
      [find, '{ order: 1042, placed: "2026-12-09", lines: [2], customer: {…} }', false],
      [rpc(call(4, "tools/call", { name: "refund_line" }), { body: result(4, text("Refunded £1.95\n on line 2.")) }), "Refunded £1.95 on line 2.", false],
      [initialized, "notification, no answer", false],
      [rpc(call(5, "tools/call", { name: "nope" }), { body: JSON.stringify({ jsonrpc: "2.0", id: 5, error: { code: -32602, message: "Unknown tool: nope" } }) }), "Error -32602: Unknown tool: nope", true],
      [rpc(call(5, "x"), { body: JSON.stringify({ jsonrpc: "2.0", id: 5, error: { message: "broke" } }) }), "Error: broke", true],
      [rpc(call(6, "tools/call", { name: "refund_line" }), { body: result(6, text("Line 2 is already\nrefunded.", true)) }), "Tool error: Line 2 is already refunded.", true],
      [rpc(call(7, "resources/list"), { body: result(7, { resources: [1, 2, 3], next: null }) }), "{ resources: [3], next: null }", false],
      [rpc([call(1, "tools/list"), call(2, "ping")], { body: "[]" }), "2 calls: tools/list, ping", false],
      [{ ...rpc(call(8, "ping"), { body: null, status: 0 }), error: "ECONNREFUSED" }, "ECONNREFUSED", true],
      [rpc(call(8, "ping"), { body: null, status: 0 }), "no response", true],
      [rpc(call(8, "ping"), { body: "oops", status: 500 }), "no answer afk could read", true],
    ];
    expect(cases.map(([e]) => words(e))).toEqual(cases.map(([, text, error]) => ({ text, error })));
  });

  it("previews a value with keys bare, strings quoted, arrays by length and nested objects folded", () => {
    expect([{ a: "b", n: 1, t: true, x: null, l: [1, 2], o: { p: 1 } }, [1, 2, 3], "plain", {}].map(previewOf)).toEqual(['{ a: "b", n: 1, t: true, x: null, l: [2], o: {…} }', "[3]", "plain", "{}"]);
  });
});

describe("a recording's servers (AFK-13855)", () => {
  it("keeps the name of an endpoint's first initialize answer", () => {
    const again = rpc(call(9, "initialize"), { body: result(9, { serverInfo: { name: "orders-again", version: "1" } }) });
    expect(rpcServers([initialize, again]).map((s) => s.name)).toEqual(["orders"]);
  });

  it("names each endpoint by its initialize answer, wherever that is in the recording, and by host and port otherwise", () => {
    const catalogue = (e: ReadableExchange) => ({ ...e, url: "http://localhost:7302/mcp" });
    expect(rpcServers([list, catalogue(list), initialize, { ...find, request: { headers: [], body: "{}" }, url: "http://localhost:9/other" }])).toEqual([
      { key: "http://localhost:7301/mcp", name: "orders", address: "localhost:7301/mcp" },
      { key: "http://localhost:7302/mcp", name: "localhost:7302", address: "localhost:7302/mcp" },
    ]);
  });
});

describe("an exchange's parts (AFK-13855)", () => {
  it("shows a tools/call's arguments and its result's text, laid out where the text is JSON", () => {
    const { request, response } = exchangeParts(find);
    expect(request).toEqual({ caption: "arguments", text: '{\n  "customer": "C-118"\n}', error: false });
    expect(response.caption).toBe("result");
    expect(response.text).toContain('\n  "order": 1042,');
  });

  it("captions an event stream's result, an error and a tool error, and another call's params and result", () => {
    const streamed = exchangeParts(rpc(call(3, "tools/call", { name: "t", arguments: {} }), { body: event({ jsonrpc: "2.0", id: 3, result: text("done") }), headers: sse }));
    const errored = exchangeParts(rpc(call(5, "x"), { body: JSON.stringify({ jsonrpc: "2.0", id: 5, error: { code: -1, message: "broke" } }) }));
    const toolError = exchangeParts(rpc(call(6, "tools/call", { name: "t" }), { body: result(6, text("No.", true)) }));
    expect([streamed, errored, toolError].map((p) => p.response)).toEqual([
      { caption: "result, from an event stream", text: "done", error: false },
      { caption: "error", text: "-1 broke", error: true },
      { caption: "tool error", text: "No.", error: true },
    ]);
    expect(exchangeParts(list)).toMatchObject({ request: { caption: "params", text: null }, response: { caption: "result" } });
    expect(exchangeParts(initialized).response).toEqual({ caption: null, text: "notification, no answer", error: false, words: true });
  });

  it("lays out the bodies of an exchange that isn't JSON-RPC, as prettyBody does", () => {
    const plain: ReadableExchange = { ...find, request: { headers: json, body: '{"coffee":"flat white"}' }, response: { headers: [], body: "ok" } };
    expect(exchangeParts(plain)).toEqual({ request: { caption: null, text: '{\n  "coffee": "flat white"\n}', error: false }, response: { caption: null, text: "ok", error: false } });
  });
});

describe("how long an http-only recording holds an exchange (AFK-13855)", () => {
  /** A tools/call whose result's text runs to `n` laid-out lines. */
  const lines = (n: number) => rpc(call(3, "tools/call", { name: "t", arguments: {} }), { body: result(3, text(Array.from({ length: n }, (_, i) => `line ${i}`).join("\n"))) });

  it("holds a notification and a bodiless 202 for 1 s, and anything else 3 s, rising 250 ms a line past 12 to 8 s at 32", () => {
    const quiet = [initialized, { ...find, request: { headers: [], body: null }, status: 202, response: { headers: [], body: null } }, { ...initialized, status: 200, response: { headers: json, body: "{}" } }];
    // A notification some server answers 200 with a body still holds 1 s.
    expect(quiet.map(holdMs)).toEqual([1000, 1000, 1000]);
    expect([1, 12, 13, 31, 32, 500].map((n) => holdMs(lines(n)))).toEqual([3000, 3000, 3250, 7750, 8000, 8000]);
  });

  it("counts a line wider than the desk part as the lines it wraps to", () => {
    expect(["x".repeat(40), "x".repeat(41), "a\n\nb", null].map(linesOf)).toEqual([1, 2, 3, 0]);
    // A one-line result of 2,000 characters holds as long as the screen takes to show it.
    expect(holdMs(rpc(call(3, "tools/call", { name: "t" }), { body: result(3, text("y".repeat(2000))) }))).toBe(8000);
  });

  it("takes the longer of the two parts, and reads the bodies of an exchange that isn't JSON-RPC", () => {
    const args = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, i]));
    expect(holdMs(rpc(call(3, "tools/call", { name: "t", arguments: args }), { body: result(3, text("ok")) }))).toBe(3000 + 10 * 250);
    const plain: ReadableExchange = { url: "http://api:3000/orders", status: 200, error: null, request: { headers: [], body: JSON.stringify(args) }, response: { headers: [], body: "" } };
    expect(holdMs(plain)).toBe(3000 + 10 * 250);
  });
});
