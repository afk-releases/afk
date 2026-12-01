import path from "node:path";

/**
 * One holder at a time per workspace checkout (AFK-2280). A run's restart
 * builds in the checkout (`prepare`, AFK-1235) and its start reads it again
 * (afk's tier seeds and serves HEAD), while the lander fast-forwards the
 * same checkout as the next landing lands. A build must never see the
 * checkout move under it, so a landing's restart holds the checkout from its
 * build until the run serves, and the lander holds it from fast-forward
 * through push. Holders queue in the order they asked.
 *
 * In memory, on `globalThis` as the lander's queue is: only the server that
 * lands moves a checkout, and only it restarts runs.
 */

interface Holder {
  tail: Promise<void>;
  holders: number;
}

const g = globalThis as unknown as { __afkCheckoutLocks?: Map<string, Holder>; __afkCheckoutFreed?: Map<string, Set<() => void>> };
const locks = (g.__afkCheckoutLocks ??= new Map<string, Holder>());
/** Who waits for a checkout to come free, by checkout (AFK-2482). */
const freed = (g.__afkCheckoutFreed ??= new Map<string, Set<() => void>>());

/** Run `fn` holding the checkout at `dir`, once whoever holds it or asked first lets go. */
export async function withCheckout<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(/*turbopackIgnore: true*/ dir);
  const lock = locks.get(key) ?? { tail: Promise.resolve(), holders: 0 };
  locks.set(key, lock);
  const before = lock.tail;
  let release!: () => void;
  lock.tail = new Promise<void>((resolve) => (release = resolve));
  lock.holders++;
  await before;
  try {
    return await fn();
  } finally {
    release();
    if (--lock.holders === 0) {
      locks.delete(key);
      for (const wake of freed.get(key) ?? []) wake();
      freed.delete(key);
    }
  }
}

/** Run `fn` holding each of these checkouts, taken in one order so two callers never wait on each other. */
export async function withCheckouts<T>(dirs: readonly string[], fn: () => Promise<T>): Promise<T> {
  const keys = [...new Set(dirs.map((d) => path.resolve(/*turbopackIgnore: true*/ d)))].sort();
  const hold = (i: number): Promise<T> => (i === keys.length ? fn() : withCheckout(keys[i], () => hold(i + 1)));
  return await hold(0);
}

/** Whether anyone holds the checkout at `dir`, or waits to: what a landing says it is waiting on. */
export function checkoutHeld(dir: string): boolean {
  return locks.has(path.resolve(/*turbopackIgnore: true*/ dir));
}

/**
 * Resolves once nobody holds the checkout at `dir` or waits to, at once
 * where nobody does (AFK-2482): what a docs export that gave up its turn
 * waits on before it rejoins its queue. Checked and subscribed in one tick,
 * so a release between a caller's `checkoutHeld` and this is never missed.
 */
export function checkoutFree(dir: string): Promise<void> {
  const key = path.resolve(/*turbopackIgnore: true*/ dir);
  if (!locks.has(key)) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const set = freed.get(key) ?? new Set();
    set.add(resolve);
    freed.set(key, set);
  });
}
