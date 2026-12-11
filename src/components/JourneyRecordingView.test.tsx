// @vitest-environment jsdom
//
// AFK-1865. A terminal journey's recording plays in a terminal, or reads as
// text step by step; an http journey's exchanges are listed under the step
// each ran in, the one under way at the playhead marked, each opening to its
// headers and bodies. Neither has a video, so the playhead is the view's own.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
    expect(screen.getByText("afk kept the first 65,536 of this body's 70,000 characters.")).toBeTruthy();
    await expectAccessible(document.body, "JourneyRecordingView");
  });

  it("lists each exchange under its step, a webhook named as one, with its bodies laid out", async () => {
    render(<JourneyRecordingView recording={{ ...recording, terminal: null }} marks={[]} label="A fixture's API, recorded" onTime={() => {}} />);
    await screen.findByText("http://api:3000/orders");
    expect(screen.getByText("1. fixture-cli add oat")).toBeTruthy();
    expect(screen.getByText("Webhook")).toBeTruthy();
    expect(screen.getByText("201 Created")).toBeTruthy();
    // The webhook's 204 has nothing to show beneath its line: no empty Response.
    expect(screen.getAllByText("Response")).toHaveLength(1);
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
