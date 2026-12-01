import type { RecordKinds } from "./journeys-spec";

/* ---------------------------------------------------------------------------
 * What a journey's slow run records, by the kinds of its surfaces
 * (AFK-1865), and the shell command it runs as.
 *
 * - **browser**: afk's kit preloaded into the product's Playwright run, a
 *   blob reporter appended for the named steps (AFK-1861).
 * - **terminal**: the command under a pseudo-terminal (`docker run -t`), its
 *   shell tracing each command behind a marker (`terminal-cast.ts`). Nothing
 *   is appended to it: a runner that names its steps is given its own blob
 *   reporter by the journey's `slow:`.
 * - **http**: afk's recording proxy (`plugin/afk/driving/http-rec.cjs`)
 *   started first in the same container, the run pointed at it by the
 *   standard proxy variables, and its webhook receiver's URL in
 *   `AFK_WEBHOOKS`, which the journey's `slow:` hands to the product. A
 *   proxy the run was already given, as a fenced cell's gateway, becomes the
 *   recording proxy's own way out (AFK-3699).
 *
 * In a cell (AFK-3699) a check's pod has no pseudo-terminal of Docker's, so
 * a terminal's run goes under the runner image's static busybox `script`,
 * copied into the pod at `PTY_DIR` ({@link ptyScript}): it gives the run a
 * pty and logs each chunk of its output with the delay before it, which the
 * pod's `compose` container turns into stamped chunks (`record-read.ts`).
 *
 * Terminal goes with http, and browser with http. A browser and a terminal
 * aren't recorded into one recording yet, nor a simulator beside either, nor
 * a simulator beside http: its Mac journey job carries no recording proxy,
 * so its run would come back with no exchanges (AFK-3783).
 * ------------------------------------------------------------------------- */

export const PROXY_URL = "http://127.0.0.1:47100";
export const WEBHOOKS_URL = "http://127.0.0.1:47101";
/** The receiver's name on the check's network, for a service sending it webhooks. */
export const WEBHOOKS_ALIAS = "afk-webhooks";
/** Where the proxy writes its exchanges, under the recording's directory. */
export const HTTP_LOG = "http.jsonl";
/** What a run exits with where afk's own part of it couldn't start. */
export const RECORD_SETUP_EXIT = 97;

/** The marker afk's PS4 puts before each traced command: bash's subshell level, function, `$$` and `$BASHPID`. */
const BASH_PS4 = "$'\\e]697;afk-cmd;${BASH_SUBSHELL};${FUNCNAME[0]:-};$$;$BASHPID\\a'";

/**
 * The script a terminal journey's command runs inside: tracing on behind the
 * marker, then the command itself. Bash says each command's depth; plain
 * `sh` doesn't, so under it every command is marked as depth one.
 */
export function tracedScript(slow: string, shell: "bash" | "sh"): string {
  const ps4 = shell === "bash" ? `PS4=${BASH_PS4}` : `PS4="$(printf '\\033]697;afk-cmd\\007')"`;
  return `${ps4}\nset -x\n${slow}`;
}

/** Where a cell's record pod puts the runner image's static busybox, for a terminal's pty (AFK-3699). */
export const PTY_DIR = "/afk-pty";
/** What `script` leaves under the recording's directory: the pty's output, the delay before each chunk, and how the run ended. */
export const TERMINAL_OUT = "terminal.out";
export const TERMINAL_TIMING = "terminal.timing";
export const TERMINAL_CODE = "terminal.code";

/**
 * The command a slow run's container runs. The product's command arrives in
 * the environment (`recordEnvOf`), so nothing in it is quoted here. Where
 * it records http, the proxy variables the run already holds (a fenced
 * cell's gateway, from the run's Secret) go to the recording proxy as its
 * own way out, and the run's are then pointed at it. The run keeps its own
 * as `AFK_RUN_PROXY` and `AFK_RUN_NO_PROXY`, empty where it had none, for
 * what its `slow:` sends unrecorded, such as an install.
 */
export function recordScript(k: Pick<RecordKinds, "terminal" | "http">, out: string): string {
  const lines: string[] = [];
  if (k.http) {
    const log = `${out}/${HTTP_LOG}`;
    lines.push(
      `command -v node >/dev/null 2>&1 || { echo "[afk] an http journey records through afk's proxy, which runs on node, and this check's image has none"; exit ${RECORD_SETUP_EXIT}; }`,
      `afk_up="\${HTTPS_PROXY:-\${https_proxy:-\${HTTP_PROXY:-$http_proxy}}}"; afk_direct="\${NO_PROXY:-$no_proxy}"`,
      // The proxy itself goes direct, or through the run's own proxy: the proxy variables are the run's, never its own.
      `env -u HTTP_PROXY -u http_proxy -u HTTPS_PROXY -u https_proxy -u NODE_USE_ENV_PROXY NODE_OPTIONS= AFK_UPSTREAM_PROXY="$afk_up" AFK_UPSTREAM_NO_PROXY="$afk_direct" node /afk-kit/http-rec.cjs ${log} &`,
      `afk_i=0; while [ ! -e ${log}.ready ]; do afk_i=$((afk_i+1)); [ $afk_i -gt 100 ] && { echo "[afk] afk's recording proxy didn't start"; exit ${RECORD_SETUP_EXIT}; }; sleep 0.1; done`,
      // What the run had before afk's, for a slow command to reach outside unrecorded, as an install does: empty where it had none.
      `export AFK_RUN_PROXY="$afk_up" AFK_RUN_NO_PROXY="$afk_direct"; unset afk_up afk_direct`,
      `export HTTP_PROXY=${PROXY_URL} http_proxy=${PROXY_URL} HTTPS_PROXY=${PROXY_URL} https_proxy=${PROXY_URL} NO_PROXY= no_proxy= NODE_USE_ENV_PROXY=1`,
    );
  }
  if (k.terminal) {
    lines.push(
      `stty cols 100 rows 30 2>/dev/null </dev/tty || stty cols 100 rows 30 2>/dev/null`,
      `printf '\\033]697;afk-clock;%s\\007' "$(date +%s%3N 2>/dev/null)"`,
      `if command -v bash >/dev/null 2>&1; then bash -c "$AFK_RUN_BASH"; else sh -c "$AFK_RUN_SH"; fi`,
    );
  } else lines.push(`sh -c "$AFK_RUN"`);
  return lines.join("\n");
}

/**
 * A terminal's run in a cell's pod (AFK-3699): {@link recordScript}, from
 * `AFK_RECORD`, under busybox's `script`, which logs each chunk's delay to
 * {@link TERMINAL_TIMING} and its bytes to {@link TERMINAL_OUT}. `script`
 * says nothing of how the run ended, so the run writes it, and the pod
 * ends as the run did. `SHELL` is set for `script`, which runs `-c` in it.
 */
export function ptyScript(out: string): string {
  return [
    `SHELL=/bin/sh ${PTY_DIR}/busybox script -q -t${out}/${TERMINAL_TIMING} -c 'sh -c "$AFK_RECORD"; echo $? > ${out}/${TERMINAL_CODE}' ${out}/${TERMINAL_OUT}`,
    `exit "$(cat ${out}/${TERMINAL_CODE} 2>/dev/null || echo 1)"`,
  ].join("\n");
}

/** The environment a slow run's script reads its command from, and the webhook receiver's URL where it records http. */
export function recordEnvOf(k: Pick<RecordKinds, "terminal" | "http">, run: string): Record<string, string> {
  const env: Record<string, string> = k.terminal ? { AFK_RUN_BASH: tracedScript(run, "bash"), AFK_RUN_SH: tracedScript(run, "sh"), TERM: "xterm-256color" } : { AFK_RUN: run };
  if (k.http) env.AFK_WEBHOOKS = WEBHOOKS_URL;
  return env;
}
