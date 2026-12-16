import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { promisify } from "node:util";
import { accountHelperDir, accountLaunch, type AccountSettings } from "./account-token";
import { afkOwnReady } from "./openbao";
import { isScriptedProvider, type Account } from "./domain/clients";
import { log } from "./log";

const execFileAsync = promisify(execFile);

/**
 * The environment afk hands its children — sessions and product runs alike.
 *
 * The rule is one sentence: **afk never gives a child a copy of its own
 * environment.** It opens a shell, exactly as Terminal.app does, and gives
 * the child what that shell produces.
 *
 * That inversion is the whole point (AFK-24). afk is itself a Next app, and
 * `next/dist/lib/bundler.js:151` does `process.env.TURBOPACK ??= '1'` inside
 * the server's own process — the deployed standalone one included. A child
 * inheriting that copy inherits the leak, and in a product on Next 15.x
 * `next/dist/lib/find-root.js:102` branches on it: `next build` compiles with
 * webpack but loads the turbo server runtime at export, giving two instances
 * of Next's `HtmlContext` and failing with `<Html> should not be imported
 * outside of pages/_document` at `/404`. Which is a lie — there is no
 * `pages/` directory. A client's Do (AFK-24) spent a whole session ruling out node
 * versions, React versions and `not-found.tsx` before suspecting the
 * environment, and reached three confidently-wrong conclusions on the way.
 *
 * This used to be a denylist of names to delete, extended reactively three
 * times and still missing this one. A denylist cannot win: `TURBOPACK` has no
 * `NEXT_` prefix, so even the prefix sweep AFK-24 proposed would have left the
 * exact bug in place while looking like a general fix (AFK-25). Starting from
 * nothing makes the whole class impossible rather than excluding one member
 * of it — the next variable Next invents is gone before it is named.
 *
 * It is also the environment a person would get. `next build`, `docker`,
 * `java`, a local https dev server behind an mkcert CA — all of it now works
 * in a session because the session gets your shell's PATH, `JAVA_HOME` and
 * `NODE_EXTRA_CA_CERTS` rather than a launchd job's eight-entry stub.
 */

/**
 * What the shell cannot invent, so afk must carry across.
 *
 * These are the per-user launchd session handles: the ssh-agent socket every
 * `git push` to a `git@` remote needs, the sandbox temp dir, and the XPC
 * plumbing the `claude` CLI reads its Keychain login through. Nothing in an
 * rc file creates them. Terminal.app doesn't create them either — it is
 * launched by launchd, inherits them, and passes them to the shell it forks.
 * afk run on a Mac holds the identical handles from the identical source, so
 * passing them on is afk playing the same role.
 *
 * This is a fixed feature of macOS rather than a list that grows with afk's
 * mistakes, which is what makes it different in kind from the denylist it
 * replaced. Its failure mode is also the right way round: miss one and a
 * specific OS facility stops working loudly (ssh asks for a passphrase),
 * rather than a build failing miles away for reasons that point at the
 * wrong repo.
 */
const LAUNCHD_HANDLES = [
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "SSH_AUTH_SOCK",
  "TMPDIR",
  "XPC_SERVICE_NAME",
  "XPC_FLAGS",
  "__CF_USER_TEXT_ENCODING",
] as const;

/**
 * Shell bookkeeping, not environment. The probe's own `cd` state and nesting
 * depth mean nothing to a child that is spawned with its own `cwd`, and
 * `_` is whatever the shell last ran (`/usr/bin/env`, here).
 */
const SHELL_LOCALS = new Set(["PWD", "OLDPWD", "SHLVL", "_"]);

/**
 * What the shell cannot invent either — for the opposite reason.
 *
 * The launchd handles above are carried across because afk holds them and the
 * shell does not. A locale is the mirror image: the shell has one to offer and
 * it is the wrong one. `/etc/zprofile` — Apple's own, line 6 — does
 *
 *     if [ -z "$LANG" ]; then export LANG=C.UTF-8; fi
 *
 * so a probe seeded with nothing can only ever come back with `C.UTF-8`, and
 * every child afk spawns then formats dates as `Sep 18` and sorts in byte
 * order while the same command in iTerm says `18 Sep` (AFK-294). Terminal.app
 * and iTerm do not get theirs from an rc file: they read the system locale and
 * set `LANG` themselves *before* forking the shell. afk is the terminal here,
 * so afk sets it — the same argument `LAUNCHD_HANDLES` makes.
 *
 * Seeding the probe rather than patching its output is what makes this
 * one-directional. The `-z` guard above sees a value and leaves it alone; a
 * `LANG` the user's own rc exports runs later and wins with no special case
 * for it; and the rc files themselves run under the real locale, which
 * `/etc/zshrc` reads — its `COMBINING_CHARS` test shells out to
 * `locale LC_CTYPE`. Patching the output could do none of those, and would
 * have to guess whether a `C.UTF-8` came from Apple's default or from someone
 * who meant it.
 *
 * `minimalEnv()` gets no locale. A child that executes nothing has nothing for
 * one to reach, and reading `AppleLocale` costs a subprocess that only the
 * probe path can afford to await.
 */

/** Where `setlocale` looks, and exactly what `locale -a` lists. */
const LOCALE_DIR = "/usr/share/locale";

/** A wedged `defaults` must not hold up a session start; 30ms is typical. */
const LOCALE_TIMEOUT_MS = 2_000;

/**
 * `AppleLocale` is an ICU identifier, not a POSIX one. It reads `en_GB` on
 * this machine, but the same key legitimately gives `en-GB`, and ICU keywords
 * after an `@` (`en_GB@currency=GBP`) mean nothing to `setlocale`.
 *
 * Exported for the tests, which is the only way to reach the shapes this
 * machine does not happen to produce. They pass `installed` too, because
 * whether a name is installed is the host's to say: glibc keeps its locales
 * compiled under /usr/lib/locale, so on Linux this directory lists none.
 */
export function posixLocale(
  appleLocale: string,
  installed: (name: string) => boolean = (name) => existsSync(`${LOCALE_DIR}/${name}`),
): string | null {
  const base = appleLocale.split("@")[0].trim().replace(/-/g, "_");
  // Anything else is not a locale name, and asking the filesystem about it
  // would be letting a stranger's string say where to look.
  if (!/^[A-Za-z]{2,3}(_[A-Za-z0-9]+){0,2}$/.test(base)) return null;
  const name = `${base}.UTF-8`;
  // A name the C library rejects makes *every* child print `setlocale: cannot
  // change locale` — louder, and further from its cause, than the wrong date
  // format. Unlisted, afk says nothing and the shell keeps its C.UTF-8.
  return installed(name) ? name : null;
}

/**
 * The locale to hand the probe, or null when this machine cannot say.
 *
 * Uncached, for the reason `shellEnv()` is uncached: ~30ms beside a 3.2s probe
 * buys never needing an afk restart to pick up a change in System Settings.
 * `defaults` by absolute path, because afk's own PATH is the one thing this
 * module refuses to trust.
 */
export async function systemLocale(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("/usr/bin/defaults", ["read", "-g", "AppleLocale"], {
      cwd: tmpdir(),
      timeout: LOCALE_TIMEOUT_MS,
    });
    return posixLocale(stdout.trim());
  } catch {
    // No such key, not a Mac, or `defaults` wedged. All three mean the same
    // thing here: say nothing, and let the shell do what it does today.
    return null;
  }
}

/**
 * A login shell is not enough: it reads `.zprofile` but not `.zshrc`, and on
 * this machine nvm and `~/.local/bin` live in `.zshrc` — so `zsh -lc` has
 * neither `node` nor `claude` on its PATH at all. `-i` is what makes the
 * probe produce the environment a person actually has. Measured 2026-08-31.
 *
 * `< /dev/null` because an interactive rc that reads stdin would otherwise
 * hang forever rather than fail.
 */
const PROBE_ARGS = ["-ilc", "env"] as const;

/** Long enough for a heavy rc (oh-my-zsh + nvm + jenv measures ~3.2s here). */
const PROBE_TIMEOUT_MS = 10_000;

function seed(locale?: string | null): Record<string, string> {
  const out: Record<string, string> = { TERM: "dumb" };
  for (const key of LAUNCHD_HANDLES) {
    const value = process.env[key];
    if (value !== undefined) out[key] = value;
  }
  // A probe with no HOME reads root's rc files, or none. Never guess the
  // others — a missing SSH_AUTH_SOCK is a fact about the machine, and
  // inventing one would hide it.
  out.HOME ??= homedir();
  if (locale) out.LANG = locale;
  return out;
}

/**
 * The environment for a child that runs no code — the classifier, and
 * nothing else so far.
 *
 * The rule above is about children that *execute*: a session running
 * `next build`, a product run booting a dev server. Those inherit whatever
 * afk leaked into itself and fail miles away, which is why they get a real
 * login shell. A child with no tools, no working directory that matters and
 * one turn to live executes nothing, so there is nothing for a leaked
 * `TURBOPACK` to reach — and a 3.2s login shell to find that out is 3.2s per
 * classification, several hundred of them in a backfill.
 *
 * So it gets the minimum, stated rather than filtered: the launchd handles
 * above, a PATH to find the CLI on, and the token of the Claude account the
 * call serves (AFK-428). An allowlist of named variables, the same
 * shape as `LAUNCHD_HANDLES` itself and the opposite of the denylist AFK-25
 * ruled out — nothing arrives here because it happened to be in
 * `process.env`, only because it is named.
 *
 * `LAUNCHD_HANDLES` is reused whole rather than subsetted. Two of the nine
 * have no use to a text-in-text-out child, but a second list would be a
 * second thing to keep in step with the first, and the members are copied
 * from `process.env` either way.
 */
export async function minimalEnv(account: Account | null): Promise<Record<string, string>> {
  return (await minimalLaunch(account)).env;
}

/**
 * `minimalEnv`, with the settings naming the account's credential helpers
 * (AFK-839): an API-key account signs a classifier in through `apiKeyHelper`
 * as it does a session, and the classifiers run with `settingSources: []`,
 * so the helper reaches them only as inline settings. Its files are kept in
 * afk's own secrets (`accountHelperDir`), never a session's.
 */
export async function minimalLaunch(
  account: Account | null,
  /**
   * Check's own turn (AFK-2634) or one of afk's own tool-less one-turn calls
   * (AFK-11303): the only calls a Roles Anywhere account's certificate is
   * written for, into `dir`, a directory of that call's own that its caller
   * removes when the call ends.
   */
  hubSigned?: { dir: string },
): Promise<{ env: Record<string, string>; settings: AccountSettings }> {
  const env = seed();
  // Not a launchd handle — the shell is normally what supplies it — but the
  // one thing without which there is no `claude` to spawn at all. The
  // deployed plist sets it explicitly; a dev server inherits it from the
  // shell it was started in.
  if (process.env.PATH) env.PATH = process.env.PATH;
  // The Claude account the call is billed to (AFK-428), which throws, naming
  // it, when its credential cannot be read. Null is for the hand-run scripts
  // alone (`classify-todos`, `replay-rest-verdict`): they serve no client,
  // so they run on whatever login the shell that started them has. Nothing
  // else is copied in, so no provider variable is inherited to drop.
  if (!account) return { env, settings: {} };
  // A scripted account (AFK-1369) has no login to give: with none, the CLI
  // would fall back to whatever login the machine has and bill it.
  if (isScriptedProvider(account.provider)) throw new Error(`${account.name} is a scripted account, which calls no model`);
  const launch = hubSigned ? await accountLaunch(account, hubSigned.dir, { hubSigned: true }) : await accountLaunch(account, accountHelperDir(account));
  return { env: { ...env, ...launch.env }, settings: launch.settings };
}

/**
 * `minimalEnv`, once afk's own secrets are loaded: on the real board the
 * token is in OpenBao (AFK-643), and in the seconds after a boot before the
 * load finishes the plain call throws. Waits as a spawn does (`afkOwnReady`),
 * then fails saying OpenBao is sealed rather than that the token is missing.
 */
export async function minimalEnvReady(account: Account | null): Promise<Record<string, string>> {
  return (await minimalLaunchReady(account)).env;
}

/** `minimalLaunch`, once afk's own secrets are loaded, as `minimalEnvReady` waits. */
export async function minimalLaunchReady(
  account: Account | null,
  hubSigned?: { dir: string },
): Promise<{ env: Record<string, string>; settings: AccountSettings }> {
  if (account) await afkOwnReady();
  return minimalLaunch(account, hubSigned);
}

/**
 * `env` output is `KEY=VALUE` per line, and a VALUE may itself contain
 * newlines (a multi-line function export, a stray path). Anything before the
 * first `=` of a line that doesn't look like a variable name is therefore a
 * continuation of the previous value, not a new record.
 */
export function parseEnvOutput(stdout: string): Record<string, string> {
  const env: Record<string, string> = {};
  let current: string | null = null;
  // `env` terminates its last record with a newline; splitting on it leaves a
  // trailing empty line that would otherwise be read as a continuation and
  // glued onto the final value.
  for (const line of stdout.replace(/\n$/, "").split("\n")) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (match) {
      current = match[1];
      env[current] = match[2];
    } else if (current !== null) {
      env[current] += `\n${line}`;
    }
  }
  for (const key of SHELL_LOCALS) delete env[key];
  return env;
}

/**
 * What the last probe that succeeded produced, when, and from which shell
 * (AFK-551).
 *
 * Two readers. `shellEnv()` answers a probe that ran out of time with it, and
 * `recentShellEnv()` serves a session start with it while a fresh probe runs
 * behind (AFK-1413). Product runs never read it while the shell answers.
 *
 * On `globalThis`, as the store's connection is (`store/bound/connection.ts`): `register` and the routes that
 * start sessions are bundled apart, so a module-level `let` gives the boot
 * probe a copy no start ever reads. Measured: a start after a good boot
 * probe still failed until it moved here.
 */
const g = globalThis as unknown as {
  __afkLastGoodShellEnv?: { env: Record<string, string>; at: number; shell: string };
  __afkShellProbe?: Promise<Record<string, string>>;
};

/** The one failure that says the machine is slow, rather than the rc broken. */
class ProbeTimeout extends Error {}

/**
 * Ask the user's shell what environment it produces.
 *
 * Uncached. The probe costs ~1–1.6s on the M5, and a run already
 * spends seconds booting a dev server, so a run always gets the shell's answer
 * of the moment. A cache that holds until afk restarts would mean editing
 * `.zshrc` changes nothing, the same shape of invisible wrongness this module
 * exists to end. Session starts take `recentShellEnv()` instead, which reuses
 * the last answer only while a fresh one is on its way. A
 * synchronous probe was never an option either; it would block the whole
 * platform's event loop for those 3.2s on every session start.
 *
 * Throws rather than falling back to `process.env`. That fallback would
 * reintroduce the leak silently, under a condition nobody would notice,
 * which is strictly worse than a session that refuses to start and says why.
 * Never called at module load, so a broken rc file cannot stop the server
 * from coming up to report it.
 *
 * One exception, and it is the shell's own words rather than afk's
 * (AFK-551): a probe that runs out of time answers with what the last good
 * probe produced, if there was one. On 2026-10-06 a load average of ~555 on
 * twelve cores pushed a ~1s probe past its limit and six starts failed with
 * nothing wrong but the machine. A timeout says the machine is slow; a
 * non-zero exit or a missing PATH says the rc is broken, and a stale
 * environment would hide that, so those still throw. With no good probe yet
 * a timeout throws too — `primeShellEnv()` is what makes that rare. Every
 * start still probes first, so a `.zshrc` edit still lands at the next
 * start the shell answers in time.
 *
 * `timeoutMs` is for the tests, which cannot wait ten seconds to watch it.
 */
export async function shellEnv(timeoutMs = PROBE_TIMEOUT_MS): Promise<Record<string, string>> {
  const shell = process.env.SHELL || "/bin/zsh";
  // Outside the try: this one never throws, and a locale that could not be
  // read must not be reported as a shell that could not be run.
  const locale = await systemLocale();
  try {
    const env = parseEnvOutput(await runProbe(shell, locale, timeoutMs));
    g.__afkLastGoodShellEnv = { env: { ...env }, at: Date.now(), shell };
    return env;
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    const lastGood = g.__afkLastGoodShellEnv;
    if (e instanceof ProbeTimeout && lastGood) {
      // Said once per start that used it, so a stale environment is never a
      // mystery: the server log names its age beside the start it served.
      const age = Math.round((Date.now() - lastGood.at) / 1000);
      log.warn("shell-env", `${shell} ${reason}; using the environment it produced ${age}s ago instead`);
      return { ...lastGood.env };
    }
    throw new Error(
      `could not read the environment from ${shell}: ${reason}\n` +
        `afk gives sessions and runs the environment your login shell produces, ` +
        `so this has to work before either can start. Check that \`${shell} -ilc env\` ` +
        `succeeds and does not wait for input.`,
    );
  }
}

/** How old a last good environment may be and still serve a session start. */
const RECENT_MAX_AGE_MS = 30 * 60_000;

/**
 * The login shell's environment for a session start, without waiting on the
 * shell when it answered recently (AFK-1413).
 *
 * A fresh `zsh -ilc env` was most of a spawn's `starting` → runner hello on
 * the M5: 1.0–1.6s of a 1.87s median (AFK-261). So a start whose shell
 * answered within `maxAgeMs` gets that answer at once, and a probe runs
 * behind it to refresh the answer for the next start. The rule above still
 * holds: a session gets what a person's login shell produces, never a copy of
 * afk's own environment. What it gives up is one start: a `.zshrc` edit
 * reaches the second start after it rather than the first.
 *
 * A probe behind that fails other than by timing out drops the last good
 * answer, so the start after it probes alone and fails saying why, as a
 * broken rc file always has. One probe at a time: starts that arrive together
 * share the probe in flight rather than each forking a shell. A different
 * `SHELL`, or an answer older than `maxAgeMs`, probes first as before.
 */
export async function recentShellEnv(maxAgeMs = RECENT_MAX_AGE_MS): Promise<Record<string, string>> {
  const shell = process.env.SHELL || "/bin/zsh";
  const lastGood = g.__afkLastGoodShellEnv;
  if (lastGood && lastGood.shell === shell && Date.now() - lastGood.at < maxAgeMs) {
    refreshShellEnv().catch((e) => {
      if (e instanceof ProbeTimeout) return;
      if (g.__afkLastGoodShellEnv === lastGood) delete g.__afkLastGoodShellEnv;
      log.warn("shell-env", "a background probe of the login shell failed", e instanceof Error ? e.message : e);
    });
    return { ...lastGood.env };
  }
  return refreshShellEnv();
}

/** `shellEnv()`, shared with any call already waiting on one. */
function refreshShellEnv(): Promise<Record<string, string>> {
  const inFlight = g.__afkShellProbe;
  if (inFlight) return inFlight.then((env) => ({ ...env }));
  const probe = shellEnv().finally(() => {
    if (g.__afkShellProbe === probe) delete g.__afkShellProbe;
  });
  g.__afkShellProbe = probe;
  return probe.then((env) => ({ ...env }));
}

/**
 * One probe soon after boot, so a server that comes up onto a saturated
 * machine has a last good environment before its first start needs one
 * (AFK-551). Fired and forgotten from `register`: it never holds up boot,
 * and a probe that fails here only means the first start probes alone, as
 * it always did.
 */
export function primeShellEnv(): void {
  shellEnv().catch((e) =>
    log.warn("shell-env", "the boot probe of the login shell failed", e instanceof Error ? e.message : e),
  );
}

/**
 * `spawn` rather than `execFile` so stdin is genuinely closed: execFile hands
 * the child an open pipe it never writes to, so an rc that reads stdin would
 * block until the timeout instead of failing at once.
 *
 * `detached` so the probe leads a process group, which is what the timeout
 * signals. An rc file that hangs has usually hung *inside something* — nvm
 * curling a version list, a nested shell — and killing the top zsh alone
 * leaves those parented to launchd, which is the class this whole timeout
 * exists to prevent (AFK-113).
 */
function runProbe(shell: string, locale: string | null, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(shell, [...PROBE_ARGS], {
      cwd: tmpdir(),
      // Next augments NodeJS.ProcessEnv to require NODE_ENV; a probe that
      // sets it would be telling the shell something, which is the opposite
      // of the point.
      env: seed(locale) as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "pipe"] as const,
      detached: true,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // Group already gone.
      }
      reject(new ProbeTimeout(`timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    const done = (e: Error) => {
      clearTimeout(timer);
      reject(e);
    };
    child.stdout.on("data", (c: Buffer) => (stdout += c));
    child.stderr.on("data", (c: Buffer) => (stderr += c));
    child.on("error", done);
    child.on("close", (code: number | null) => {
      clearTimeout(timer);
      // An rc file that writes to stderr is normal and harmless; only the
      // exit code says whether the environment on stdout can be trusted.
      if (code !== 0) {
        done(new Error(`exited with code ${code}${stderr.trim() ? `: ${stderr.trim()}` : ""}`));
        return;
      }
      // A shell that starts, succeeds and reports no PATH has not done what
      // was asked of it — better to say so than to hand a child no PATH.
      if (!/^PATH=/m.test(stdout)) {
        done(new Error("produced no PATH"));
        return;
      }
      resolve(stdout);
    });
  });
}
