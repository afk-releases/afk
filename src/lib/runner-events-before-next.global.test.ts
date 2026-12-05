import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";

/**
 * The line saying runners' outbox posts go before Next is written once a
 * process (AFK-13190, Verification standard 2.15): its mark is on
 * globalThis, so two bundles' copies of the module share it. Its own file,
 * because it resets the module registry.
 */

vi.mock("./runner-events-gate", async (actual) => ({ ...(await actual<typeof import("./runner-events-gate")>()), beforeNext: async () => "s1" }));
vi.mock("./runner-events", () => ({ answerEvents: async () => Response.json({ acked: 1, watched: false }) }));

afterEach(() => {
  vi.resetModules();
  delete (globalThis as { __afkEventsBeforeNext?: boolean }).__afkEventsBeforeNext;
});

/** One post through a copy of the hook, on a server of its own. */
async function postThrough(hook: typeof import("./runner-events-before-next")): Promise<number> {
  const server = http.createServer((req, res) => hook.answerBeforeNext(req, res, () => false));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/runner/s1/events`, { method: "POST", body: "{}" });
  await res.text();
  await new Promise<void>((r) => server.close(() => r()));
  return res.status;
}

it("says once a process that posts go before Next, whichever bundle's copy took the first", async () => {
  const lines: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  // Every copy of log.ts writes here, so a line from either copy is seen.
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array, ...rest: unknown[]) => {
    lines.push(String(chunk));
    return (write as (c: string | Uint8Array, ...r: unknown[]) => boolean)(chunk, ...rest);
  });
  const first = await import("./runner-events-before-next");
  vi.resetModules();
  const second = await import("./runner-events-before-next");
  expect(second.answerBeforeNext).not.toBe(first.answerBeforeNext);
  expect(await postThrough(first)).toBe(200);
  expect(await postThrough(second)).toBe(200);
  expect(await postThrough(first)).toBe(200);
  out.mockRestore();
  expect(lines.filter((l) => l.includes("runners' outbox posts are answered before Next"))).toHaveLength(1);
});
