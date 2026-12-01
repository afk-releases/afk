// @vitest-environment jsdom
//
// AFK-10864. Copy beside a fenced block reads as accessible to axe at rest,
// once it has copied, and once it has selected where the clipboard refused;
// its name holds the word it shows each time.

import { createRef } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import CodeCopy from "./CodeCopy";
import { expectAccessible } from "./test-a11y";

afterEach(cleanup);

function renderBeside(text: string) {
  const block = createRef<HTMLElement | null>() as { current: HTMLElement | null };
  render(
    <div className="code-block flex">
      <pre ref={(el) => void (block.current = el)}>{text}</pre>
      <CodeCopy text={text} block={block} />
    </div>,
  );
}

describe("CodeCopy", () => {
  it("reads as accessible at rest and once it has copied", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    renderBeside("pnpm exec vitest run");
    await expectAccessible(document.body, "CodeCopy at rest");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy code" })));
    expect(writeText).toHaveBeenCalledWith("pnpm exec vitest run");
    await expectAccessible(document.body, "CodeCopy copied");
  });

  it("reads as accessible once it has selected where the clipboard refused", async () => {
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => Promise.reject(new Error("denied")) }, configurable: true });
    renderBeside("pnpm exec vitest run");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy code" })));
    expect(screen.getByRole("button", { name: "Selected" })).toBeTruthy();
    expect(window.getSelection()?.toString()).toBe("pnpm exec vitest run");
    await expectAccessible(document.body, "CodeCopy selected");
  });
});
