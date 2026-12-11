// @vitest-environment jsdom
//
// AFK-1865. A terminal journey's recording plays in a terminal, or reads as
// text step by step; an http journey's exchanges are listed under the step
// each ran in, the one under way at the playhead marked, each opening to its
// headers and bodies. Neither has a video, so the playhead is the view's own.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JourneyRecordingLine } from "@/lib/domain/journeys";
import { toHar } from "@/lib/http-record";
import { expectAccessible } from "./test-a11y";
import { aMinuteOn, expectFailureLine, FAILURES } from "./test-failures";

const written: string[] = [];
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    open() {}
    dispose() {}
    reset() {
      written.length = 0;
    }
    write(s: string) {
      written.push(s);
    }
  },
}));

const cast = [
  JSON.stringify({ version: 2, width: 100, height: 30 }),
  JSON.stringify([0.5, "o", "$ "]),
  JSON.stringify([0.6, "o", "fixture-cli add oat\r\n"]),
  JSON.stringify([1.2, "o", "\x1b[32madded\x1b[0m oat\r\n"]),
  JSON.stringify([3, "o", "$ "]),
  JSON.stringify([3.1, "o", "fixture-cli list\r\n"]),
  JSON.stringify([3.5, "o", "oat\r\n"]),
].join("\n");

const har = toHar([
  {
    exchange: {
      kind: "request",
      seq: 1,
      started: 0,
      ms: 9,
      request: { method: "POST", url: "http://api:3000/orders", httpVersion: "1.1", headers: [{ name: "Content-Type", value: "application/json" }], body: '{"coffee":"flat white"}', bodySize: 23 },
      response: { status: 201, statusText: "Created", headers: [], body: '{"id":7}', bodySize: 8 },
      error: null,
    },
    step: 0,
    offsetMs: 600,
  },
  {
    exchange: {
      kind: "webhook",
      seq: 2,
      started: 0,
      ms: 1,
      request: { method: "POST", url: "http://127.0.0.1:47101/orders", httpVersion: "1.1", headers: [], body: '{"order":7}', bodySize: 11 },
      response: { status: 204, statusText: "No Content", headers: [], body: "", bodySize: 0 },
      error: null,
    },
    step: 1,
    offsetMs: 3100,
  },
]);

const recording: JourneyRecordingLine = {
  id: "r1",
  state: "recorded",
  reasons: [],
  sha: "1234567890abcdef",
  at: "2026-10-29T10:00:00.000Z",
  durationMs: 6000,
  steps: [
    { title: "fixture-cli add oat", offsetMs: 500 },
    { title: "fixture-cli list", offsetMs: 3000 },
  ],
  failedStep: null,
  error: null,
  clip: null,
  terminal: "/rec?part=terminal",
  http: "/rec?part=http",
};

beforeEach(() => {
  vi.stubGlobal("fetch", async (url: string) => new Response(url.includes("terminal") ? cast : har));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  written.length = 0;
});

const { default: JourneyRecordingView } = await import("./JourneyRecordingView");

describe("a terminal and http recording (AFK-1865)", () => {
  it("plays the terminal up to the playhead, and reads as text step by step", async () => {
    const marks = recording.steps.map((s, i) => ({ step: i + 1, offsetMs: s.offsetMs }));
    const ref = { current: null as { playFrom: (ms: number) => void } | null };
    render(<JourneyRecordingView ref={ref} recording={recording} marks={marks} label="A fixture's CLI, recorded" onTime={() => {}} />);
    await screen.findByText("Read as text");
    await screen.findByText("1. fixture-cli add oat", { exact: false });
    // Named by the speed it shows, then what it is (AFK-6858).
    expect(screen.getByRole("button", { name: "1× playback speed" }).getAttribute("aria-label")).toBeNull();
    // Before Play, it shows where the journey ends rather than an empty box.
    await waitFor(() => expect(written.join("")).toContain("oat\r\n"));
    await act(async () => {
      fireEvent.keyDown(screen.getByRole("slider", { name: "Seek" }), { key: "End" });
    });
    expect(written.join("")).toContain("fixture-cli list\r\n");
    fireEvent.click(screen.getByRole("button", { name: "Read as text" }));
    const texts = [...document.querySelectorAll("ol pre")].map((p) => p.textContent);
    expect(texts).toEqual(["$ fixture-cli add oat\nadded oat", "$ fixture-cli list\noat"]);
    await expectAccessible(document.body, "JourneyRecordingView");
  });

  it("says what the recording left out: the exchanges past those kept, and a body cut short (AFK-8984)", async () => {
    const doc = JSON.parse(har);
    doc.log.comment = "afk kept the first 500 exchanges of this recording, and not the 12 after them";
    doc.log.entries[0].response.content.comment = "afk kept the first 65,536 of this body's 70,000 characters";
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(doc)));
    render(<JourneyRecordingView recording={{ ...recording, terminal: null }} marks={[]} label="A fixture's API, recorded" onTime={() => {}} />);
    expect(await screen.findByText("afk kept the first 500 exchanges of this recording, and not the 12 after them.")).toBeTruthy();
    // With the body it describes, beneath the opened row's Response and as sent.
    expect(screen.getAllByText("afk kept the first 65,536 of this body's 70,000 characters.").length).toBeGreaterThan(0);
    await expectAccessible(document.body, "JourneyRecordingView");
  });

  it("lists each exchange under its step, a webhook named as one, with its bodies laid out", async () => {
    render(<JourneyRecordingView recording={{ ...recording, terminal: null }} marks={[]} label="A fixture's API, recorded" onTime={() => {}} />);
    const list = within(await screen.findByRole("region", { name: "HTTP exchanges" }));
    await list.findByText("http://api:3000/orders");
    expect(screen.getByText("1. fixture-cli add oat")).toBeTruthy();
    expect(list.getByText("Webhook")).toBeTruthy();
    expect(list.getByText("201 Created")).toBeTruthy();
    // The webhook's 204 has nothing to show beneath its line: no empty Response, opened or as sent.
    const webhook = within(list.getByText("Webhook").closest("details")!);
    expect(webhook.queryByText("Response")).toBeNull();
    expect(list.getAllByText("Response")).toHaveLength(2);
    expect([...document.querySelectorAll("pre")].map((p) => p.textContent)).toContain('{\n  "coffee": "flat white"\n}');
    // At the start, nothing is under way; at the end, the webhook is.
    expect(document.querySelector("details.border-primary")).toBeNull();
    await act(async () => {
      fireEvent.keyDown(screen.getByRole("slider", { name: "Seek" }), { key: "End" });
    });
    expect(document.querySelector("details.border-primary")?.textContent).toContain("Webhook");
    await expectAccessible(document.body, "JourneyRecordingView");
  });
});

describe("HTTPS afk passed through unread (AFK-13854)", () => {
  // Shaped like a recording made before the fold: every tunnel held 3 s at its own offset.
  const tunnel = (host: string, started: number, offsetMs: number, error: string | null = null) => ({
    exchange: { kind: "tunnel" as const, seq: null, started, ms: 2000, request: { method: "CONNECT", url: host, httpVersion: "HTTP/1.1", headers: [], body: null, bodySize: 1500 }, response: { status: 200, statusText: "Tunnelled, not decrypted", headers: [], body: null, bodySize: 400_000 }, error },
    step: null,
    offsetMs,
  });
  const old = toHar([
    tunnel("registry.npmjs.org:443", 0, 0),
    tunnel("registry.npmjs.org:443", 1000, 3000, "socket hang up"),
    tunnel("cdn.example:8443", 1500, 6000),
    tunnel("registry.npmjs.org:443", 40_000, 9000),
    { exchange: { kind: "request", seq: 5, started: 50_000, ms: 9, request: { method: "POST", url: "http://api:3000/orders", httpVersion: "1.1", headers: [], body: null, bodySize: 0 }, response: { status: 201, statusText: "Created", headers: [], body: null, bodySize: 0 }, error: null }, step: 0, offsetMs: 12_000 },
  ]);

  it("folds the connections to one host in one group into one row, at the first one's place, marked while any of them is under way", async () => {
    vi.stubGlobal("fetch", async () => new Response(old));
    render(<JourneyRecordingView recording={{ ...recording, terminal: null, durationMs: 15_000 }} marks={[]} label="A fixture's API, recorded" onTime={() => {}} />);
    await screen.findByText("HTTPS to registry.npmjs.org");
    const rows = [...document.querySelectorAll("summary")].map((s) => s.textContent);
    expect(rows.slice(0, 2)).toEqual(["HTTPS to registry.npmjs.org3 connections · 1.2 MB receivednot decrypted", "HTTPS to cdn.example:84431 connection · 400 KB receivednot decrypted"]);
    expect(screen.getByText("afk passes HTTPS through without reading it, so it shows only where each connection went and how much it carried: 3 connections over 42 s, 5 KB sent and 1.2 MB received.")).toBeTruthy();
    expect(screen.getByText("1 ended with an error: socket hang up").className).toContain("text-destructive");
    expect(screen.queryByText("CONNECT")).toBeNull();
    // At 0:05 the second npm connection is under way, which is the folded row's.
    await act(async () => {
      fireEvent.keyDown(screen.getByRole("slider", { name: "Seek" }), { key: "ArrowRight" });
    });
    expect(document.querySelector("details.border-primary")?.textContent).toContain("HTTPS to registry.npmjs.org");
    await act(async () => {
      fireEvent.keyDown(screen.getByRole("slider", { name: "Seek" }), { key: "ArrowRight" });
    });
    // At 0:10 the fourth, after cdn.example's, is still the npm row's.
    expect(document.querySelector("details.border-primary")?.textContent).toContain("HTTPS to registry.npmjs.org");
    await act(async () => {
      fireEvent.keyDown(screen.getByRole("slider", { name: "Seek" }), { key: "End" });
    });
    expect(document.querySelector("details.border-primary")?.textContent).toContain("http://api:3000/orders");
    await expectAccessible(document.body, "JourneyRecordingView");
  });
});

describe("a recording whose files' read fails (AFK-8509)", () => {
  it.each(FAILURES)("fed $name, its terminal and its HTTP exchanges say why, and draw once a read answers", async ({ reply, words }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let failing = true;
    vi.stubGlobal("fetch", async (url: string) => (failing ? reply() : new Response(url.includes("terminal") ? cast : har)));
    render(<JourneyRecordingView recording={recording} marks={[]} label="A fixture's CLI, recorded" onTime={() => {}} />);
    expectFailureLine(await screen.findByText(`This recording's terminal couldn't be read. ${words}`));
    expectFailureLine(await screen.findByText(`This recording's HTTP exchanges couldn't be read. ${words}`));
    failing = false;
    await aMinuteOn();
    expect(await screen.findByText("http://api:3000/orders")).toBeTruthy();
    expect(await screen.findByText("Read as text")).toBeTruthy();
    expect(screen.queryByText(/couldn't be read/)).toBeNull();
  });
});

describe("an MCP journey's recording, read as JSON-RPC (AFK-13855)", () => {
  const json = [{ name: "Content-Type", value: "application/json" }];
  /** Exchange `n` with an MCP server at `url`, placed at `step` and `offsetMs` of the walk. */
  const placed = ({ n, url, message, response, step, offsetMs }: { n: number; url: string; message: object; response: { body: string; headers?: { name: string; value: string }[]; status?: number }; step: number | null; offsetMs: number }) => ({
    exchange: {
      kind: "request" as const,
      seq: n,
      started: n,
      ms: 10 + n,
      request: { method: "POST", url, httpVersion: "1.1", headers: [...json, { name: "Mcp-Session-Id", value: "s-1" }], body: JSON.stringify(message), bodySize: 0 },
      response: { status: response.status ?? 200, statusText: response.status === 202 ? "Accepted" : "OK", headers: response.headers ?? json, body: response.body, bodySize: response.body.length },
      error: null,
    },
    step,
    offsetMs,
  });
  const orders = "http://localhost:7301/mcp";
  const catalogue = "http://localhost:7302/mcp";
  const result = (id: number, r: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result: r });
  const text = (t: string, isError = false) => ({ content: [{ type: "text", text: t }], ...(isError ? { isError } : {}) });
  const stream = `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } })}\n\nevent: message\ndata: ${result(3, text('{"order":1042,"lines":["A","B"]}'))}\n\n`;
  const mcpHar = toHar([
    placed({ n: 1, url: orders, message: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, response: { body: result(1, { serverInfo: { name: "orders", version: "0.4.2" } }) }, step: 0, offsetMs: 0 }),
    placed({ n: 2, url: orders, message: { jsonrpc: "2.0", method: "notifications/initialized" }, response: { body: "", status: 202 }, step: 0, offsetMs: 3000 }),
    placed({ n: 3, url: catalogue, message: { jsonrpc: "2.0", id: 2, method: "tools/list" }, response: { body: result(2, { tools: [{ name: "get_product" }] }) }, step: 0, offsetMs: 4000 }),
    placed({ n: 4, url: orders, message: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "find_orders", arguments: { customer: "C-118" } } }, response: { body: stream, headers: [{ name: "Content-Type", value: "text/event-stream" }] }, step: 1, offsetMs: 7000 }),
    placed({ n: 5, url: orders, message: { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "refund_line", arguments: { order: 1042, line: 2 } } }, response: { body: result(4, text("Line 2 of order 1042 is already refunded.", true)) }, step: 1, offsetMs: 10_000 }),
  ]);
  const mcp: JourneyRecordingLine = { ...recording, terminal: null, durationMs: 13_000, steps: [{ title: "It connects", offsetMs: 0 }, { title: "It refunds a line", offsetMs: 7000 }] };
  const pres = (at: Element) => [...at.querySelectorAll("pre")].map((p) => p.textContent);
  const seek = (key: string) => act(async () => fireEvent.keyDown(screen.getByRole("slider", { name: "Seek" }), { key }));

  it("names each call, its server and its outcome on its row, the servers once above the list, a tool error in red", async () => {
    vi.stubGlobal("fetch", async () => new Response(mcpHar));
    render(<JourneyRecordingView recording={mcp} marks={[]} label="An MCP journey, recorded" onTime={() => {}} />);
    const list = within(await screen.findByRole("region", { name: "HTTP exchanges" }));
    expect([...within(list.getByRole("list", { name: "Servers" })).getAllByRole("listitem")].map((l) => l.textContent)).toEqual(["orderslocalhost:7301/mcp", "localhost:7302localhost:7302/mcp"]);
    const rows = [...document.querySelectorAll("section li > details > summary")].map((s) => s.textContent);
    expect(rows).toEqual([
      "ordersinitializeorders 0.4.211 ms",
      "ordersnotifications/initializednotification, no answer12 ms",
      "localhost:7302tools/list1 tool: get_product13 ms",
      "orderstools/callfind_orders{ order: 1042, lines: [2] }14 ms",
      "orderstools/callrefund_lineTool error: Line 2 of order 1042 is already refunded.15 ms",
    ]);
    expect(list.getByText("Tool error: Line 2 of order 1042 is already refunded.").className).toContain("text-destructive");
    expect(list.getByText("orders 0.4.2").className).toContain("text-muted-foreground");
    // Each row and its disclosure is 44pt below lg (AFK-2089).
    for (const s of document.querySelectorAll("section summary")) expect(s.className).toContain("min-h-11");
    await expectAccessible(document.body, "JourneyRecordingView");
  });

  it("shows the readable exchange at the playhead on its screen: at 0:00 before Play, then each call's arguments and result", async () => {
    vi.stubGlobal("fetch", async () => new Response(mcpHar));
    render(<JourneyRecordingView recording={mcp} marks={[]} label="An MCP journey, recorded" onTime={() => {}} />);
    const shown = within(await screen.findByRole("group", { name: "An MCP journey, recorded: the exchange at the playhead" }));
    expect(shown.getByText("initialize")).toBeTruthy();
    expect(shown.getByText("result")).toBeTruthy();
    expect(pres(shown.getByText("result").closest("div")!.parentElement!)).toContain('{\n  "serverInfo": {\n    "name": "orders",\n    "version": "0.4.2"\n  }\n}');
    // 0:05, then 0:10: the call under way at each.
    await seek("ArrowRight");
    const at5 = within(screen.getByRole("group", { name: /the exchange at the playhead/ }));
    expect(at5.getByText("tools/list")).toBeTruthy();
    expect(at5.getByText("localhost:7302")).toBeTruthy();
    await seek("ArrowRight");
    const at10 = within(screen.getByRole("group", { name: /the exchange at the playhead/ }));
    expect(at10.getByText("refund_line")).toBeTruthy();
    expect(at10.getByText("arguments")).toBeTruthy();
    expect(at10.getByText("tool error")).toBeTruthy();
    expect(at10.getByText("Line 2 of order 1042 is already refunded.").className).toContain("text-destructive");
    expect(screen.getByRole("group", { name: /the exchange at the playhead/ }).textContent).toContain("200 · 15 ms");
    // Back to the start, the first call again.
    await seek("Home");
    expect(within(screen.getByRole("group", { name: /the exchange at the playhead/ })).getByText("initialize")).toBeTruthy();
    await expectAccessible(document.body, "JourneyRecordingView");
  });

  it("opens a row to its Request and Response, with its headers and whole messages folded beneath, an event stream as its messages", async () => {
    vi.stubGlobal("fetch", async () => new Response(mcpHar));
    render(<JourneyRecordingView recording={mcp} marks={[]} label="An MCP journey, recorded" onTime={() => {}} />);
    const list = within(await screen.findByRole("region", { name: "HTTP exchanges" }));
    const row = list.getByText("find_orders").closest("details")!;
    const opened = within(row);
    expect(opened.getByText("result, from an event stream")).toBeTruthy();
    expect(opened.getByText("arguments")).toBeTruthy();
    expect(pres(row)).toContain('{\n  "order": 1042,\n  "lines": [\n    "A",\n    "B"\n  ]\n}');
    const whole = opened.getByText("Headers and whole messages").closest("details")!;
    expect(whole.open).toBe(false);
    expect(within(whole).getByText(/Mcp-Session-Id: s-1/)).toBeTruthy();
    const sent = [...whole.querySelectorAll("pre")].map((p) => p.textContent);
    expect(sent).toContain('{\n  "jsonrpc": "2.0",\n  "method": "notifications/progress",\n  "params": {\n    "progress": 1\n  }\n}\n\n{\n  "jsonrpc": "2.0",\n  "id": 3,\n  "result": {\n    "content": [\n      {\n        "type": "text",\n        "text": "{\\"order\\":1042,\\"lines\\":[\\"A\\",\\"B\\"]}"\n      }\n    ]\n  }\n}');
    await expectAccessible(document.body, "JourneyRecordingView");
  });

  it("shows the first readable exchange before Play, where nothing readable starts at 0:00", async () => {
    const late = JSON.parse(mcpHar);
    for (const e of late.log.entries) e._afkOffsetMs += 1500;
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(late)));
    render(<JourneyRecordingView recording={mcp} marks={[]} label="An MCP journey, recorded" onTime={() => {}} />);
    const shown = within(await screen.findByRole("group", { name: "An MCP journey, recorded: the exchange at the playhead" }));
    expect(shown.getByText("initialize")).toBeTruthy();
  });

  it("says so where the recording holds no exchange afk could read, and keeps a terminal as the screen beside the new summaries", async () => {
    const tunnelOnly = toHar([{ exchange: { kind: "tunnel", seq: null, started: 0, ms: 5, request: { method: "CONNECT", url: "registry.npmjs.org:443", httpVersion: "HTTP/1.1", headers: [], body: null, bodySize: 1 }, response: { status: 200, statusText: "Tunnelled, not decrypted", headers: [], body: null, bodySize: 2 }, error: null }, step: null, offsetMs: 0 }]);
    vi.stubGlobal("fetch", async () => new Response(tunnelOnly));
    render(<JourneyRecordingView recording={mcp} marks={[]} label="An MCP journey, recorded" onTime={() => {}} />);
    const none = await screen.findByText("No exchange afk could read");
    expect(none.className).toContain("text-muted-foreground");
    cleanup();
    vi.stubGlobal("fetch", async (url: string) => new Response(url.includes("terminal") ? cast : mcpHar));
    render(<JourneyRecordingView recording={{ ...mcp, terminal: "/rec?part=terminal" }} marks={[]} label="An MCP journey, recorded" onTime={() => {}} />);
    await screen.findByText("Read as text");
    expect(await screen.findByText("orders 0.4.2")).toBeTruthy();
    expect(screen.queryByRole("group", { name: /the exchange at the playhead/ })).toBeNull();
  });
});
