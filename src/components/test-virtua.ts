import { createElement, type ReactElement, type ReactNode } from "react";

/**
 * virtua's `Virtualizer` drawing every row it holds, as a list drawn whole
 * did: for tests of what a session's transcript draws rather than of which
 * of its rows are drawn (AFK-14903). The real one, given its scroller by
 * `scrollRef`, finds it a microtask after it mounts, and jsdom has no layout
 * to measure, so a test that asserts as soon as an event is in would see no
 * row. A test file swaps it in with
 * `vi.mock("virtua", async (real) => ({ ...(await real()), ...(await import("./test-virtua")) }))`.
 */
export function Virtualizer<T>({
  data,
  children,
}: {
  data?: ArrayLike<T>;
  children: ReactNode | ((item: T, index: number) => ReactElement);
}) {
  return createElement("div", null, typeof children === "function" ? Array.from(data ?? [], (item, i) => children(item, i)) : children);
}
