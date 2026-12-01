/**
 * The class the work the board starts runs at, below the board's own
 * (AFK-3363).
 *
 * A board run at the `Interactive` class, as the M5's launchd job ran it
 * until AFK-2282, has a thread Colima's vCPUs don't preempt, and whatever it
 * spawns inherits that class, so a Do's build or suite would compete with
 * the board's thread at its own level. So the heavy roots it starts — a
 * session's runner, a product's run — start clamped to `utility` with
 * `taskpolicy -c`, the class they had before. The
 * clamp is inherited by everything below them, and `taskpolicy` execs the
 * command, so its pid and process group are the command's own. Never `-b`,
 * which confines work to the efficiency cores. The lander's checks run in
 * Colima's VM and keep its class.
 */
export const WORK_CLAMP = "utility";

const TASKPOLICY = "/usr/sbin/taskpolicy";

/** `command` and `args` as spawned clamped to WORK_CLAMP; unchanged off macOS, which has no taskpolicy. */
export function clamped(command: string, args: readonly string[], platform: NodeJS.Platform = process.platform): [string, string[]] {
  if (platform !== "darwin") return [command, [...args]];
  return [TASKPOLICY, ["-c", WORK_CLAMP, command, ...args]];
}
