import { outsideCall } from "./call-via";
import { outsideRequest } from "./request-note";
import { outsideCount } from "./store/connection";
import { asHolder } from "./thread-share";

/**
 * Run a session's pump outside whatever started it (AFK-12766): a runner's
 * hello that adopted the session, a person's press or a clock's tick. The
 * pump outlives them all, so its statements are the server's own, never the
 * request's, its count's or its call's, and the thread's shares name its
 * resumes `session <job>`, never the starter's route or clock.
 */
export function apartFromStarter<T>(job: string | null, pump: () => T): T {
  const holder = `session ${job ?? "pump"}`;
  return outsideCall(() => outsideRequest(() => outsideCount(() => asHolder(holder, pump))));
}
