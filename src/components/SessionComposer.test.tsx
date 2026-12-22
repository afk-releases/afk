// @vitest-environment jsdom
//
// The Explorations composer starts nothing it can't name (AFK-8507): until
// `/api/models` answers, the dial claims no model, Loading… stands beside it,
// and Start waits; a failed read says so above the box and is made again.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionComposer } from "./SessionChrome";
import { unsupportedTypesMessage } from "@/lib/attachments";

const catalogue = {
  models: [{ value: "opus", displayName: "Opus", description: "", supportsEffort: true, supportedEffortLevels: ["low", "high"] }],
  default: "opus",
  defaultEffort: "high",
};

const ok = (body: unknown) => ({ ok: true, status: 200, headers: new Headers(), json: async () => body }) as unknown as Response;
const down = () =>
  ({ ok: false, status: 503, headers: new Headers({ "content-type": "text/plain" }), text: async () => "no healthy upstream" }) as unknown as Response;

let n = 0;
/** A scope of its own per test, so no read is shared between them. */
const scope = () => `product=p${++n}`;

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function typeAndStart() {
  const box = screen.getByPlaceholderText("Ask anything");
  fireEvent.change(box, { target: { value: "look into it" } });
  fireEvent.keyDown(box, { key: "Enter" });
}

describe("the Explorations composer before its models answer", () => {
  it("claims no model and holds Start while the read is held", async () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    const onStart = vi.fn();
    render(<SessionComposer placeholder="Ask anything" starting={false} onStart={onStart} seedFor={scope()} />);
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByText("Claude Code's default")).toBeNull();
    expect(screen.queryByText("Opus")).toBeNull();
    typeAndStart();
    expect((screen.getByRole("button", { name: "Start session" }) as HTMLButtonElement).disabled).toBe(true);
    expect(onStart).not.toHaveBeenCalled();
  });

  it("says a failed read above the box, waits, and starts on what the dial says once a re-read answers", async () => {
    vi.useFakeTimers();
    const replies = [down(), ok(catalogue)];
    vi.stubGlobal("fetch", vi.fn(async () => replies.shift() ?? ok(catalogue)));
    const onStart = vi.fn();
    render(<SessionComposer placeholder="Ask anything" starting={false} onStart={onStart} seedFor={scope()} />);
    await act(() => vi.advanceTimersByTimeAsync(10));
    const line = screen.getByText("The models couldn't be read. afk answered 503: no healthy upstream. Start waits until they're in.");
    expect(line.getAttribute("role")).toBe("status");
    expect(line.className).toContain("text-muted-foreground");
    expect(screen.queryByText("Loading…")).toBeNull();
    typeAndStart();
    expect(onStart).not.toHaveBeenCalled();

    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(screen.queryByText(/couldn't be read/)).toBeNull();
    expect(screen.getByText("Opus")).toBeTruthy();
    fireEvent.keyDown(screen.getByPlaceholderText("Ask anything"), { key: "Enter" });
    expect(onStart).toHaveBeenCalledWith("look into it", "opus", [], "high");
  });

  it("names the seeded model where the catalogue came back empty, since a start sends it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ok({ models: [], default: "opus", defaultEffort: null })));
    const onStart = vi.fn();
    render(<SessionComposer placeholder="Ask anything" starting={false} onStart={onStart} seedFor={scope()} />);
    expect(await screen.findByText("opus")).toBeTruthy();
    expect(screen.queryByText("Claude Code's default")).toBeNull();
    typeAndStart();
    expect(onStart).toHaveBeenCalledWith("look into it", "opus", [], null);
  });
});

// AFK-11246: a file the composer refuses reads under the box as an alert, never in the browser's alert().
describe("the composer refusing a file", () => {
  it("reads the refusal as an alert", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ok(catalogue)));
    const alerted = vi.spyOn(window, "alert").mockImplementation(() => {});
    const { container } = render(<SessionComposer placeholder="Ask anything" starting={false} onStart={() => {}} seedFor={scope()} />);
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => fireEvent.change(input, { target: { files: [new File(["x"], "tool.exe", { type: "application/x-msdownload" })] } }));
    const line = await screen.findByRole("alert");
    expect({ line: line.textContent, alerted: alerted.mock.calls.length }).toEqual({ line: unsupportedTypesMessage(["tool.exe"]), alerted: 0 });
  });

  it("refuses an older Word file in the one shared sentence (AFK-14763)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ok(catalogue)));
    const { container } = render(<SessionComposer placeholder="Ask anything" starting={false} onStart={() => {}} seedFor={scope()} />);
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => fireEvent.change(input, { target: { files: [new File(["x"], "notes.doc", { type: "application/msword" })] } }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Unsupported file type: notes.doc. Supported types: images (PNG, JPG, GIF, WebP), text files, PDFs, and Word, Excel and PowerPoint files (DOCX, XLSX, PPTX).",
    );
  });

  it("holds a Word, Excel and PowerPoint file as chips drawn as a PDF's, and refuses one past the cap before reading it (AFK-14763)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ok(catalogue)));
    const { container } = render(<SessionComposer placeholder="Ask anything" starting={false} onStart={() => {}} seedFor={scope()} />);
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const office = ["brief.docx", "budget.xlsx", "deck.pptx"].map((name) => new File(["PK"], name, { type: "" }));
    await act(async () => fireEvent.change(input, { target: { files: [...office, new File(["%PDF"], "spec.pdf", { type: "application/pdf" })] } }));
    await screen.findByTitle("spec.pdf");
    const chip = (name: string) => screen.getByTitle(name).parentElement!;
    // Each chip carries the document glyph and no thumbnail, as the PDF's does.
    const drawn = (name: string) => ({ glyph: chip(name).querySelectorAll("svg").length > 0, thumb: chip(name).querySelector("img") !== null });
    expect(["brief.docx", "budget.xlsx", "deck.pptx"].map(drawn)).toEqual(Array(3).fill(drawn("spec.pdf")));
    expect(screen.queryByRole("alert")).toBeNull();

    const big = new File(["PK"], "huge.pptx", { type: "" });
    Object.defineProperty(big, "size", { value: 40 * 2 ** 20 });
    await act(async () => fireEvent.change(input, { target: { files: [big] } }));
    expect({ line: (await screen.findByRole("alert")).textContent, chip: screen.queryByTitle("huge.pptx") }).toEqual({ line: "huge.pptx is 40 MB, more than the 32 MB afk reads.", chip: null });
  });
});
