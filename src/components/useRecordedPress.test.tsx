// @vitest-environment jsdom
//
// AFK-11245. A press afk only records draws its result at once, sends a
// second press after the first, holds the drawn value over any read until
// afk has answered and its own read has landed, and puts back what afk last
// answered on a refusal, in pressFailure's words.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Sent } from "@/lib/write-gate";
import { useRecordedPress } from "./useRecordedPress";

type Out = { value: number | null; answer: (res?: Partial<Sent<unknown>>) => void };
const writes: Out[] = [];
const send = (value: number | null) =>
  new Promise<Sent<unknown>>((resolve) =>
    writes.push({ value, answer: (res) => resolve({ ok: true, status: 200, data: {}, ...res } as Sent<unknown>) }),
  );
const refuse = { ok: false, status: 0, line: "afk couldn't be reached." } as const;

/** A read the press starts once afk answers, which the test lands when it chooses. */
let landRead = () => {};
const startRead = () => new Promise<void>((r) => (landRead = r));

function Probe({ stored, read }: { stored: number | null; read?: () => unknown }) {
  const p = useRecordedPress(stored, send, "Couldn't change it", read);
  return (
    <>
      <button onClick={() => p.press((p.shown ?? 0) + 1)}>Raise</button>
      <span data-testid="shown">{p.shown ?? "∞"}</span>
      {p.failure && <p role="alert">{p.failure}</p>}
    </>
  );
}

const shown = () => screen.getByTestId("shown").textContent;
const raise = () => screen.getByRole("button", { name: "Raise" }) as HTMLButtonElement;

afterEach(() => {
  cleanup();
  writes.length = 0;
});

describe("a press afk only records", () => {
  it("draws its value at once, never locks, and keeps focus while its write is out", () => {
    render(<Probe stored={3} />);
    raise().focus();
    fireEvent.click(raise());
    expect(shown()).toBe("4");
    expect(writes.map((w) => w.value)).toEqual([4]);
    expect(raise().disabled).toBe(false);
    expect(document.activeElement).toBe(raise());
  });

  it("draws a second press too, and sends only the latest once the first returns", async () => {
    render(<Probe stored={3} />);
    fireEvent.click(raise());
    fireEvent.click(raise());
    fireEvent.click(raise());
    expect(shown()).toBe("6");
    expect(writes.map((w) => w.value)).toEqual([4]);
    await act(async () => writes[0].answer());
    expect(writes.map((w) => w.value)).toEqual([4, 6]);
    expect(shown()).toBe("6");
  });

  it("keeps the drawn value over a read that lands while the write is out", async () => {
    const { rerender } = render(<Probe stored={3} />);
    fireEvent.click(raise());
    rerender(<Probe stored={3} />);
    rerender(<Probe stored={2} />);
    expect(shown()).toBe("4");
    await act(async () => writes[0].answer());
    expect(shown()).toBe("4");
    rerender(<Probe stored={4} />);
    expect(shown()).toBe("4");
  });

  it("keeps it over a read begun before afk answered, until the read the press starts lands", async () => {
    const { rerender } = render(<Probe stored={3} read={startRead} />);
    fireEvent.click(raise());
    await act(async () => writes[0].answer());
    // A poll begun before the answer lands after it, still carrying 3.
    rerender(<Probe stored={3} read={startRead} />);
    expect(shown()).toBe("4");
    // The press's own read lands: from here the store draws what afk holds, whatever it is.
    rerender(<Probe stored={5} read={startRead} />);
    expect(shown()).toBe("4");
    await act(async () => landRead());
    expect(shown()).toBe("5");
  });

  it("puts the control back to what afk holds on a refusal, and says why as an alert", async () => {
    render(<Probe stored={3} />);
    fireEvent.click(raise());
    await act(async () => writes[0].answer(refuse));
    expect(shown()).toBe("3");
    expect(screen.getByRole("alert").textContent).toBe("Couldn't change it: afk couldn't be reached.");
    // The next press clears the line.
    fireEvent.click(raise());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("puts it back to the last value afk took where a later press is refused", async () => {
    render(<Probe stored={3} />);
    fireEvent.click(raise());
    fireEvent.click(raise());
    await act(async () => writes[0].answer());
    await act(async () => writes[1].answer(refuse));
    expect(writes.map((w) => w.value)).toEqual([4, 5]);
    expect(shown()).toBe("4");
    expect(screen.getByRole("alert").textContent).toBe("Couldn't change it: afk couldn't be reached.");
  });

  it("sends nothing for a press back to what afk took while it was out", async () => {
    function Both({ stored }: { stored: number }) {
      const p = useRecordedPress(stored, send, "Couldn't change it");
      return (
        <>
          <button onClick={() => p.press(p.shown + 1)}>Raise</button>
          <button onClick={() => p.press(p.shown - 1)}>Lower</button>
          <span data-testid="shown">{p.shown}</span>
        </>
      );
    }
    render(<Both stored={3} />);
    fireEvent.click(raise());
    fireEvent.click(screen.getByRole("button", { name: "Lower" }));
    fireEvent.click(raise());
    await act(async () => writes[0].answer());
    expect(writes.map((w) => w.value)).toEqual([4]);
    expect(shown()).toBe("4");
  });
});
