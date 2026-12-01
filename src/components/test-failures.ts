import { act } from "@testing-library/react";
import { expect, vi } from "vitest";
import { POLL_MS } from "@/lib/client-data";

/**
 * The two failures every read outside `useDetail` is fed (AFK-8509): the hub
 * door's 504, whose body is plain text, and a fetch that rejects, with the
 * words `failureLine` gives each.
 */
export const FAILURES = [
  {
    name: "the door's 504",
    reply: async () => new Response("upstream request timeout", { status: 504, headers: { "content-type": "text/plain" } }),
    words: "afk answered 504: upstream request timeout. It may still go through.",
  },
  {
    name: "a rejected fetch",
    reply: async (): Promise<Response> => {
      throw new TypeError("Failed to fetch");
    },
    words: "afk couldn't be reached.",
  },
] as const;

/** A browser's own words, which no failure line shows. */
const BROWSER_WORDS = ["Load failed", "Failed to fetch", "Unexpected token", "The string did not match the expected pattern"];

/** The shared line is muted and `role="status"`, and nothing on the page is in a browser's own words. */
export function expectFailureLine(line: HTMLElement): void {
  expect(line.getAttribute("role")).toBe("status");
  expect(line.className).toContain("text-muted-foreground");
  for (const words of BROWSER_WORDS) expect(document.body.textContent).not.toContain(words);
}

/** A minute on, past `useAgainWhile`'s longest gap, so a failed place reads again; under `vi.useFakeTimers({ shouldAdvanceTime: true })`. */
export function aMinuteOn(): Promise<void> {
  return act(async () => {
    await vi.advanceTimersByTimeAsync(POLL_MS);
  });
}
