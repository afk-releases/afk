import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Writes a `date` into `dir`, for a test's PATH, that holds the clock a step's run reads to tell whether `timeout`
 * ended it (AFK-13437). `cross` reads the start at 1000.999 s and every later read at 1001.001 s, 2 ms apart across a
 * second boundary, in whole seconds or nanoseconds as asked. `nonano` prints `%N` as it is and `bare` prints nothing
 * for it, as a `date` without it may, and both read whole seconds from the real one. Any other format goes to the
 * real `date`.
 */
export function fakeDate(dir: string, mode: "cross" | "nonano" | "bare"): void {
  const real = execFileSync("sh", ["-c", "command -v date"], { cwd: dir, encoding: "utf8" }).trim();
  const reads = path.join(dir, "date-reads");
  const clock =
    mode === "nonano" ? `[ "$*" = +%s%N ] && { echo "$('${real}' +%s)%N"; exit 0; }`
    : mode === "bare" ? `[ "$*" = +%s%N ] && exec '${real}' +%s`
    : [
        `n=$(cat '${reads}' 2>/dev/null || echo 0); echo $((n + 1)) > '${reads}'`,
        `if [ "$n" = 0 ]; then s=1000; ns=999000000; else s=1001; ns=001000000; fi`,
        `if [ "$*" = +%s ]; then echo $s; else echo $s$ns; fi; exit 0`,
      ].join("\n");
  writeFileSync(path.join(dir, "date"), `#!/bin/sh\ncase "$*" in +%s|+%s%N) ;; *) exec '${real}' "$@" ;; esac\n${clock}\nexec '${real}' "$@"\n`, { mode: 0o755 });
}
