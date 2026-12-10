import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The part of a request's work running now (AFK-13770), which
 * `thread-share.ts` times each resume of a request to while its window is
 * open. A module of its own, importing nothing of afk's, so the runner
 * link, which the Mac agent's suite loads, marks its parts without loading
 * the window's clocks and readers. On `globalThis`, as `thread-share.ts`'s
 * own state is (Verification standard 2.15).
 */

/** A part of a request's work: settled once the work it was given has. */
export interface Part {
  name: string;
  settled: boolean;
}

const g = globalThis as unknown as { __afkThreadPartV1?: AsyncLocalStorage<Part>; __afkThreadPartBegunV1?: () => void };

/** The part of a request running now. */
export const parts = (g.__afkThreadPartV1 ??= new AsyncLocalStorage<Part>());

/** What `thread-share.ts` counts as each part begins: the request it begins in, once a window. */
export function onPartBegun(fn: () => void): void {
  g.__afkThreadPartBegunV1 = fn;
}

/** Tell whatever counts parts that one is beginning. */
export function partBegun(): void {
  g.__afkThreadPartBegunV1?.();
}

/**
 * Run `work` as the part `name` of the request being served: while a
 * thread-share window is open, each resume of the request inside it, and
 * of what it starts, is timed to the part, with its CPU time. Outside a
 * request it marks nothing that is read.
 */
export async function threadPart<T>(name: string, work: () => Promise<T>): Promise<T> {
  const part: Part = { name, settled: false };
  partBegun();
  try {
    return await parts.run(part, work);
  } finally {
    part.settled = true;
  }
}
