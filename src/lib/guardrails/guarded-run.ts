import { parse as parseYaml } from "yaml";

/**
 * Whether a repo's checks still run the guardrail guards whole on every
 * landing (AFK-9262). The guards that keep .afk/guardrails.yaml honest run
 * from a config of their own on a listed path, so a landing's checks reach
 * them only through .afk/checks.yaml, which isn't listed: it changes too
 * often to hold every change for the Security lead. Where the lander runs
 * main's checks file over the branch's tree, this reads the branch's copy,
 * and a branch whose checks.yaml stops the guards fails the guards at its
 * own landing, run by main's command, before main ever carries the change.
 * Where the product holds guardrail changes, a branch that changes the file
 * runs its own declarations instead (AFK-9937), so its own `guardrails`
 * check runs, and the Security lead's verdict on every change to the file
 * (`ALWAYS_GUARDED`) stands in this guard's place, as AFK-9933 chose.
 *
 * Some check has to gate landings (`on` absent or `land`, in the file's image,
 * with no `image:` or `build:` of its own), run on every one (no `paths`, no
 * `key` a published run could stand in for, no `shards`), set no env of its
 * own, run over the checkout as setup left it (no `needs`, whose keeps are
 * unpacked into it, and first of its `pod` in the file's order, since a pod's
 * checks run in turn over one checkout), and run `node node_modules/vitest/vitest.mjs
 * run --config <config>` with nothing that narrows it: only
 * `--maxWorkers`, `--outputFile` and `--reporter` as `default` or afk's own
 * json reporter, a guardrail file itself, beside the config, in a
 * command whose other steps, joined only by `&&`, are the OOM score's `echo`.
 * It runs vitest by node alone, never through pnpm, corepack or npx: `pnpm
 * exec` loads a root .pnpmfile.cjs the branch writes, whatever its flags,
 * npm's exec takes `node-options` from the branch's .npmrc, and corepack
 * runs the pnpm the branch's `packageManager` names (AFK-9306).
 * A command wrapped in scripts/cpu-use.sh is read inside it, as
 * scripts/check-reach.mts reads it. And the file around it has to leave that
 * run alone: its `env:` holds only the names and values in `FILE_ENV`, since a
 * PATH, NODE_OPTIONS, npm_config_* or COREPACK_HOME of the branch's choosing
 * could put another vitest or pnpm in its place, and its `setup:` only the
 * OOM step, the frozen install and node-pty's build, since setup runs over
 * the tree before every check and could delete a guard. Both run a pnpm
 * pinned by version in the command, not the branch's `packageManager`, with
 * the branch's own code switched off: the install with `--ignore-scripts`,
 * so the root project's preinstall, install, postinstall and prepare don't
 * run, and `--ignore-pnpmfile`; node-pty's build as a named rebuild, which
 * runs neither (`rebuild --pending` runs the root's scripts), with the
 * pnpmfile off (AFK-9306). The file's `image:` digest, its
 * `keep:` of setup's node_modules, and what the install fetches by the
 * branch's package.json and lockfile are the Security standard's Supply
 * chain, not read here.
 */

export const GUARDRAIL_CONFIG = "src/lib/guardrails/vitest.config.mts";

/** The one way a command may run vitest: by node, from the install's own copy. */
const VITEST_BY_NODE = ["node", "node_modules/vitest/vitest.mjs"];

/** The flags beside `--config` that change how a run reports or how wide it runs, never which tests. */
const HARMLESS_FLAG = /^--(maxWorkers=\d+|reporter=(default|\.\/scripts\/vitest-json-report\.mts)|outputFile(\.\w+)?=\S+)$/;

/** The step every afk check runs first, raising its own OOM score. */
const OOM_STEP = /^echo \d+ > \/proc\/self\/oom_score_adj$/;

/** The file-level env a run may stand in, each name at exactly this value; any other name, or value, is refused. */
export const FILE_ENV: Record<string, string> = { COREPACK_HOME: "/cache/corepack", COREPACK_ENABLE_DOWNLOAD_PROMPT: "0", NO_COLOR: "1" };

/** A pnpm pinned by version, which corepack runs whatever the branch's `packageManager` names. */
const PINNED_PNPM = String.raw`corepack pnpm@\d+\.\d+\.\d+`;
const STORE = String.raw`--store-dir \/cache\/[\w-]+(\/[\w-]+)*`;

/**
 * The setup steps a run may follow: the OOM step, the frozen install into a
 * store under /cache with the branch's scripts and pnpmfile off, and
 * node-pty's build where the install left it unbuilt.
 */
const SETUP_STEP = [
  OOM_STEP,
  new RegExp(String.raw`^sh scripts\/cpu-use\.sh '${PINNED_PNPM} install --frozen-lockfile --ignore-scripts --ignore-pnpmfile ${STORE}'$`),
  new RegExp(String.raw`^sh scripts\/cpu-use\.sh 'test -f node_modules\/node-pty\/build\/Release\/pty\.node \|\| ${PINNED_PNPM} rebuild node-pty --config\.ignore-pnpmfile=true ${STORE}'$`),
];

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/** Why a command doesn't run the config whole, or null where it does. */
export function commandRefusal(wrapped: string, config = GUARDRAIL_CONFIG): string | null {
  const run = /^sh scripts\/cpu-use\.sh '([^']*)'$/.exec(wrapped.trim())?.[1] ?? wrapped.trim();
  if (/\|\||;|`|\$\(|\n|(^|[^&])&($|[^&])|(^|[^|])\|($|[^|])/.test(run)) return "joins its steps by more than `&&`";
  const steps = run.split("&&").map((s) => s.trim());
  const runs = steps.filter((s) => /\bvitest\b/.test(s));
  if (runs.length !== 1) return "runs no single vitest";
  for (const step of steps) if (step !== runs[0] && !OOM_STEP.test(step)) return `runs \`${step}\` beside vitest`;
  const words = runs[0].split(/\s+/);
  if (words.some((w) => /^(pnpm|corepack|npx|npm)$/.test(w))) return "runs vitest through a package manager, which runs the branch's own code first";
  if (VITEST_BY_NODE.some((w, i) => words[i] !== w)) return "runs vitest through something else";
  if (words[VITEST_BY_NODE.length] !== "run") return "runs vitest but not `vitest run`";
  let configs = 0;
  const rest = words.slice(VITEST_BY_NODE.length + 1);
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i];
    if (w === "--config" || w === "-c") {
      if (rest[++i] !== config) return `names another config, ${rest[i] ?? "none"}`;
      configs++;
    } else if (w.startsWith("--config=")) {
      if (w.slice("--config=".length) !== config) return `names another config, ${w.slice("--config=".length)}`;
      configs++;
    } else if (!HARMLESS_FLAG.test(w)) return `narrows the run with \`${w}\``;
  }
  return configs === 1 ? null : `doesn't name ${config} by --config`;
}

/** Why a checks file's own env or setup could change what any check runs, or null where neither does. */
export function fileRefusal(doc: Record<string, unknown>): string | null {
  if (doc.env !== undefined) {
    if (!isRecord(doc.env)) return "has an env: that isn't a map";
    for (const [k, v] of Object.entries(doc.env)) if (FILE_ENV[k] !== String(v)) return `sets ${k} to ${String(v)} in the file's env`;
  }
  if (doc.setup !== undefined) {
    const steps = typeof doc.setup === "string" ? [doc.setup] : doc.setup;
    if (!Array.isArray(steps)) return "has a setup: that isn't a list";
    for (const step of steps) if (typeof step !== "string" || !SETUP_STEP.some((r) => r.test(step.trim()))) return `runs \`${String(step)}\` in setup`;
  }
  return null;
}

/** Why one check doesn't run the config whole on every landing, or null where it does. */
export function checkRefusal(c: unknown, config = GUARDRAIL_CONFIG): string | null {
  if (typeof c === "string") c = { run: c };
  if (!isRecord(c)) return "isn't a check";
  if (c.on !== undefined && c.on !== "land") return "doesn't gate a landing";
  if (c.where !== undefined && c.where !== "image") return "doesn't run in the image";
  if (c.paths !== undefined) return "declares paths, so skips some landings";
  if (c.key !== undefined) return "declares a key, so a published run can stand in for it";
  if (c.shards !== undefined) return "runs as shards";
  if (c.image !== undefined || c.build !== undefined) return "runs in an image of its own";
  if (c.needs !== undefined && !(Array.isArray(c.needs) && c.needs.length === 0)) return "needs another check, whose keep reaches its checkout first";
  if (c.env !== undefined && !(isRecord(c.env) && Object.keys(c.env).length === 0)) return "sets env of its own";
  if (typeof c.run !== "string") return "runs nothing";
  return commandRefusal(c.run, config);
}

/** Why a check runs after another over the same checkout, in the pod it shares, or null where it runs first or alone. */
export function podRefusal(name: string, c: unknown, checks: [string, unknown][]): string | null {
  const pod = isRecord(c) ? c.pod : undefined;
  if (pod === undefined) return null;
  const first = checks.find(([, x]) => isRecord(x) && x.pod === pod);
  return first && first[0] !== name ? `runs after ${first[0]} in pod ${String(pod)}, over the checkout it leaves` : null;
}

/** The checks of a checks.yaml that run the config whole on every landing, by name. */
export function wholeRuns(text: string, config = GUARDRAIL_CONFIG): string[] {
  const doc = parseYaml(text) as unknown;
  if (!isRecord(doc) || !isRecord(doc.checks)) return [];
  if (fileRefusal(doc) !== null) return [];
  const checks = Object.entries(doc.checks);
  return checks
    .filter(([name, c]) => checkRefusal(c, config) === null && podRefusal(name, c, checks) === null)
    .map(([name]) => name);
}
