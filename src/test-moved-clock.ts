import { afterEach, beforeEach } from "vitest";

/**
 * The clock moved (AFK-8074): with `AFK_CLOCK_SHIFT_MS` set, as
 * `pnpm test:moved-clock` sets it beside a zone away from UTC, every test in
 * the file reads a `Date` that runs at real speed that many milliseconds
 * ahead. A test that reads the real day or zone fails under the move where it
 * passed at the real clock, which is what Verification standard 2.2 sends
 * back. vitest.config.mts loads this file only where the variable is set.
 *
 * Only the reads of now move: `new Date()`, `Date()` and `Date.now()`. A
 * `Date` made from a value, `Date.parse`, `Date.UTC` and `instanceof Date`
 * are the real ones, and so is `performance.now()`. A clock the move can't
 * reach, such as a child process's or a script's `date`, still reads the real
 * time, so a test that sets the moved `Date` against one fails for that
 * reason, which a proof names with why.
 */

const RealDate = globalThis.Date;
/** The real clock, taken once, so neither the move nor a spy on `Date.now` reaches it. */
const realNow = RealDate.now.bind(RealDate);

/**
 * The moved stand-in for `Date`, `shiftMs` ahead of the real clock. Its
 * `Date.now` is a slot of its own (AFK-8798): `vi.spyOn(Date, "now")` reads
 * and writes it through the traps, so a mocked value reads as the test set
 * it, a `Date.now` saved before the spy runs once on the moved clock, putting
 * the spy back puts the moved `now` back, and the real `Date` is never
 * touched. `new Date()` reads the real clock, never the slot, as the real
 * `Date` ignores a spy on its `now`.
 */
export function movedDate(shiftMs: number): DateConstructor {
  const now = () => realNow() + shiftMs;
  let slot: PropertyDescriptor = { ...Object.getOwnPropertyDescriptor(RealDate, "now"), value: now };
  return new Proxy(RealDate, {
    construct: (target, args, newTarget) => (args.length === 0 ? Reflect.construct(target, [now()], newTarget) : Reflect.construct(target, args, newTarget)),
    apply: () => new RealDate(now()).toString(),
    get: (target, key, receiver) => (key === "now" ? (slot.get ? slot.get.call(receiver) : slot.value) : Reflect.get(target, key, receiver)),
    getOwnPropertyDescriptor: (target, key) => (key === "now" ? { ...slot } : Reflect.getOwnPropertyDescriptor(target, key)),
    defineProperty: (target, key, descriptor) => {
      if (key !== "now") return Reflect.defineProperty(target, key, descriptor);
      // `Date.now = f` defines only a value, so keep the rest of the slot.
      const kept = { configurable: slot.configurable, enumerable: slot.enumerable };
      slot = "get" in descriptor || "set" in descriptor ? { ...kept, ...descriptor } : { ...kept, writable: slot.writable ?? true, value: slot.value, ...descriptor };
      return true;
    },
  });
}

/**
 * Put the moved `Date` in place of the one standing, and hand back what puts
 * that one back. vitest's fake timers take whatever `Date` stands when
 * `vi.useFakeTimers` is called, so `vi.setSystemTime` still sets the exact
 * clock a test asks for, and `vi.useRealTimers` puts the moved one back.
 */
export function installMovedClock(shiftMs: number): () => void {
  const before = globalThis.Date;
  const moved = movedDate(shiftMs);
  globalThis.Date = moved;
  return () => {
    if (globalThis.Date === moved) globalThis.Date = before;
  };
}

/** The offset `AFK_CLOCK_SHIFT_MS` names, or null where it names none. */
export function clockShift(env: Record<string, string | undefined>): number | null {
  const raw = env.AFK_CLOCK_SHIFT_MS;
  if (!raw) return null;
  const shift = Number(raw);
  if (!Number.isFinite(shift)) throw new Error(`AFK_CLOCK_SHIFT_MS is not a number of milliseconds: ${raw}`);
  return shift;
}

/**
 * What puts the moved `Date` back where vitest put the real one:
 * `vi.setSystemTime` without fake timers, then `vi.useRealTimers`, restores
 * vitest's own copy of the real `Date` rather than the one it found, so the
 * tests after it would read the real clock.
 */
export function keepMoved(shiftMs: number): () => void {
  return () => {
    if (globalThis.Date === RealDate) installMovedClock(shiftMs);
  };
}

const shift = clockShift(process.env);
if (shift !== null) {
  installMovedClock(shift);
  const again = keepMoved(shift);
  beforeEach(again);
  afterEach(again);
}
