// @vitest-environment jsdom
//
// AFK-864, AFK-10869. An ask's reason form; Can't do this…'s own fields: At step, starting at the step
// you're on, and a box for what the command printed, held to the output
// field's 64 KB.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ListedTodo } from "@/lib/domain/todos";

// Every write is refused as unreached: a send says why under its field (AFK-11246).
const sent = vi.fn(async () => ({ ok: false, status: 0, data: {}, line: "afk couldn't be reached." }));
vi.mock("./useWrite", () => ({ useWriter: () => () => sent, useOwnWriter: () => () => sent }));
import { AskReasonForm, sendBackTooLarge, startingStep } from "./AskReasonForm";
import { expectAccessible } from "./test-a11y";

afterEach(cleanup);

const at = new Date().toISOString();
const four = [{ text: "Save the script" }, { text: "Run it in a terminal" }, { text: "Paste the line it prints" }, { text: "Read the restarts" }];
const ask = (askTicks: ListedTodo["askTicks"] = null) => ({ hold: "ask" as const, askSteps: four, holdAction: null, askTicks });
const tick = (step: number) => ({ step, text: four[step - 1].text, by: null, at });

describe("Can't do this…'s fields", () => {
  it("read as accessible to axe, at the step you're on with a paste in the box", async () => {
    const todo = { id: "id-AFK-1", ref: "AFK-1", productId: "p1", clickOp: null, ...ask([tick(1), tick(2)]) } as unknown as ListedTodo;
    render(<AskReasonForm kind="sendback" todo={todo} onSent={() => {}} onCancel={() => {}} />);
    expect(screen.getByRole("combobox", { name: "At step" }).textContent).toContain("3 · Paste the line it prints");
    fireEvent.change(screen.getByLabelText("What it printed, if anything"), { target: { value: "one\ntwo\n" } });
    expect(screen.getByText("2 lines")).toBeTruthy();
    await expectAccessible(document.body, "AskReasonForm");
  });

  it("ask only the reason of Send as work… and Won't do…", () => {
    const todo = { id: "id-AFK-1", ref: "AFK-1", productId: "p1", clickOp: null, ...ask() } as unknown as ListedTodo;
    render(<AskReasonForm kind="decline" todo={todo} onSent={() => {}} />);
    expect(screen.getByRole("textbox", { name: "Won't do" })).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByLabelText("What it printed, if anything")).toBeNull();
  });

  it("read a refused send under the field as an alert, in place of what sending does, never the browser's (AFK-11246)", async () => {
    const alerted = vi.spyOn(window, "alert").mockImplementation(() => {});
    const todo = { id: "id-AFK-1", ref: "AFK-1", productId: "p1", clickOp: null, ...ask() } as unknown as ListedTodo;
    render(<AskReasonForm kind="decline" todo={todo} onSent={() => {}} />);
    const box = screen.getByRole("textbox", { name: "Won't do" });
    fireEvent.change(box, { target: { value: "Not ours" } });
    fireEvent.click(screen.getByRole("button", { name: "Won't do" }));
    const line = await screen.findByRole("alert");
    expect({
      words: line.textContent,
      afterBox: !!(box.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING),
      hint: screen.queryByText(/It closes as won't do/),
      sent: sent.mock.calls.length,
      alerted: alerted.mock.calls.length,
    }).toEqual({ words: "afk couldn't be reached.", afterBox: true, hint: null, sent: 1, alerted: 0 });
    alerted.mockRestore();
  });

  it("start at the step you're on, the last where every step is ticked, and none on an ask with no steps", () => {
    expect(startingStep(ask())).toBe(1);
    expect(startingStep(ask([tick(1), tick(2)]))).toBe(3);
    expect(startingStep(ask([tick(1), tick(2), tick(3), tick(4)]))).toBe(4);
    expect(startingStep({ hold: "ask", askSteps: null, holdAction: null, askTicks: null })).toBeNull();
  });

  it("refuse a send-back past 64 KB, as an output field's tick is refused", () => {
    expect(sendBackTooLarge("x", { step: 3, output: "y".repeat(1000) })).toBeNull();
    expect(sendBackTooLarge("x", { step: 3, output: "y".repeat(65 * 1024) })).toMatch(/^That is 66 KB, and afk keeps at most 64 KB/);
  });
});
