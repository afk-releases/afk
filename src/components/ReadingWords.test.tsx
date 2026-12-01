// @vitest-environment jsdom
//
// AFK-5438. What a region says while Releases' first reading after a boot
// is still under way: a status line, so a screen reader hears it, which the
// region replaces with the reading once the server's nudge brings it.

import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import ReadingWords, { useReadAgainAt } from "./ReadingWords";
import { expectAccessible } from "./test-a11y";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("ReadingWords", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    render(<ReadingWords>Releases is still being read. It shows here once it&apos;s in.</ReadingWords>);
    await expectAccessible(document.body, "ReadingWords");
  });

  it("is a status line, inline where it sits in a line of text", () => {
    const { rerender } = render(<ReadingWords>Releases is still being read.</ReadingWords>);
    expect(screen.getByRole("status").tagName).toBe("P");
    rerender(<ReadingWords inline>Releases is still being read.</ReadingWords>);
    expect(screen.getByRole("status").tagName).toBe("SPAN");
  });
});

describe("useReadAgainAt (AFK-8806)", () => {
  it("asks again just past the time afk reads a failed reading again, then every few seconds while it still fails, and not after it stops", async () => {
    vi.useFakeTimers();
    const refresh = vi.fn(async () => {});
    const retryAt = new Date(Date.now() + 60_000).toISOString();
    const { rerender, unmount } = renderHook(({ at }: { at: string | null }) => useReadAgainAt(at, refresh), { initialProps: { at: retryAt as string | null } });
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(refresh).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(600));
    expect(refresh).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(refresh).toHaveBeenCalledTimes(2);
    rerender({ at: null });
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(refresh).toHaveBeenCalledTimes(2);
    unmount();
  });
});
