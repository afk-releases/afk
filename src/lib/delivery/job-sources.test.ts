import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { fixtureSources, HUB_LISTS } from "./cluster-base-tree.fixture";
import { JOB_SOURCES, jobSourcePaths, NO_JOB_SCRIPTS, parseJobSources } from "./job-source";

/**
 * What a helm target's Job carries of afk (AFK-11016): each install script
 * job-sources.json names gets only its set, so the set must hold everything
 * the Job reads. Read two ways. Statically, every reach a set's files make
 * through their own directory lands in the set, or is one no Job makes,
 * with why, and every form the read can't resolve fails: the Job applies,
 * and a reach made in apply alone rests on this read. And by a run: each
 * Job's script in diff mode, under the branches its installation's hub.env
 * takes, from a tree unpacked as `jobCommand` unpacks `source.tgz`, prints
 * what the whole checkout prints, and hands its stand-ins the same files.
 * Each tree is copied from the checkout, since a check's pod holds no git.
 * The list's read at a pinned commit, its fallback and its refusals run on a
 * repo of the test's own.
 */
const ROOT = path.join(__dirname, "../../..");
const SETS = Object.entries(parseJobSources(readFileSync(path.join(ROOT, JOB_SOURCES), "utf8")));
/** A synchronous spawn holds the worker past vitest's own timeout, so each carries one. */
const SPAWN_MS = 60_000;

const dir = mkdtempSync(path.join(tmpdir(), "job-sources-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Whether `rel` is one of `paths` or under one. */
const inSet = (rel: string, paths: string[]) => paths.some((p) => rel === p || rel.startsWith(`${p}/`));

/**
 * The reaches `files`, a set's, make out of `paths`, or into a test file,
 * each as its file and line; a line `NO_PIN_REACHES` names counts in
 * `seen` instead. A test file's own reaches are passed over, since no
 * delivery runs one (AFK-11046).
 */
function outsideOf(paths: string[], files: string[], read: (file: string) => string, seen: Map<string, number>): string[] {
  const outside: string[] = [];
  for (const file of files.filter((f) => !TEST_FILE.test(f))) {
    for (const r of reachesIn(file, read(file))) {
      const key = `${file}: ${r.line}`;
      if (key in NO_PIN_REACHES) seen.set(key, (seen.get(key) ?? 0) + 1);
      else if (r.to === null || !inSet(r.to, paths) || TEST_FILE.test(r.to)) outside.push(`${file}: ${r.line.trim()}${r.to === null ? " (not read)" : ` → ${r.to}`}`);
    }
  }
  return outside;
}

/** Every file under `rel`, or `rel` itself. */
const filesOf = (rel: string): string[] =>
  statSync(path.join(ROOT, rel)).isDirectory()
    ? readdirSync(path.join(ROOT, rel))
        .filter((n) => !["__pycache__", "node_modules", ".terraform"].includes(n))
        .flatMap((n) => filesOf(`${rel}/${n}`))
    : [rel];

/**
 * Reaches out of a set no delivery makes, or that a delivery makes and no
 * read at the pin needs, by file and the whole line that makes them, each
 * with why, true of its own line. Each line must be there exactly once: a
 * set fails on any other reach, and on one of these no file makes any
 * longer.
 */
const NO_PIN_REACHES: Record<string, string> = {
  'deploy/hub/install.sh:     | bash "$DIR/switch-gap.sh" "$CTX" "$INST" "$DIR/../.."':
    "switch_gap runs only from refuse_direct with AFK_DELIVERY_ID unset (deploy/delivery.sh), at a cutover a person runs from a clone of afk, and helmJob sets AFK_DELIVERY_ID on every Job",
  'deploy/hub/rehearsal-recarry.sh: REPO="$(cd "$DIR/../.." && pwd)"': "run by hand on a rehearsal's copy, never by a Job",
  'deploy/hub/image.sh: AFK="$(git -C "$DIR" rev-parse --show-toplevel)"': "builds the hub's images, run by hand, never by a Job",
  'deploy/hub/pull-release.py: AFK = os.path.abspath(os.path.join(HERE, "..", ".."))':
    "an installation's pin made into its release.json, run by hand from a checkout of afk-releases/afk at the pin (AFK-12421), never by a Job",
  'deploy/cluster-base/images.sh: OUT="$DIR/../../src/lib/cluster-base-images.ts"': "run by hand after a version moves, to write afk's own source; no install script runs it",
  [`deploy/cell/base.sh: eval "$(grep -E '^[A-Z_]+_VERSION=[^ ]+|^CLUSTER_AUTOSCALER_CHART=[^ ]+' "$DIR/../cluster-base/install.sh" | sed -E 's/[[:space:]]+#.*$//')"`]:
    "base.sh is a person's bring-up step for a cell's own cluster (examples/aws/README.md); no fence delivery runs it",
  'deploy/cell/base.sh:   sed "s/{{mirror}}/$AFK_IMAGE_MIRROR/g" "$DIR/../cluster-base/image-mirror.yaml" | k apply --server-side -f - >/dev/null':
    "base.sh is a person's bring-up step for a cell's own cluster (examples/aws/README.md); no fence delivery runs it",
  'deploy/cell/base.sh: DIGESTS="$DIR/../cluster-base/digests"':
    "base.sh is a person's bring-up step for a cell's own cluster (examples/aws/README.md); no fence delivery runs it",
  'deploy/cell/base.sh: . "$DIR/../copy/sources.sh"':
    "base.sh is a person's bring-up step for a cell's own cluster (examples/aws/README.md); no fence delivery runs it",
  'deploy/cell/base.sh: fetch() { fetch_source "$WORK" "$1" "$DIR/../copy/sources.json" "$DIR/../cluster-base/sources.json"; }':
    "base.sh is a person's bring-up step for a cell's own cluster (examples/aws/README.md); no fence delivery runs it",
  'deploy/cell/install.sh:     TGZ="$DIR/dist/afk-cell-$VERSION.tgz"': "the take-down's package, which package.sh has just written into dist/, the set's own output; nothing at the pin",
  'deploy/cell/install.sh:   [ "$AFK_CELL_CHART" -ef "$DIR/dist/afk-cell-$VERSION.tgz" ] || cp "$AFK_CELL_CHART" "$DIR/dist/afk-cell-$VERSION.tgz"': "copies the package handed in as AFK_CELL_CHART into dist/, the set's own output; nothing at the pin",
  'deploy/cell/install.sh: TGZ="$DIR/dist/afk-cell-$VERSION.tgz"': "the package this delivery has just copied or packaged into dist/, the set's own output; nothing at the pin",
  "deploy/cell/live-release-key.mts: if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {": "the module's main guard compares its own URL with the script run; it names no file",
  'deploy/cell/package.sh: ROOT="$(cd "$DIR/../.." && pwd)"':
    "the repo's root, where package.sh reads only `git status` over the chart's sources, for a warning; a delivery runs package.sh only at the take-down, which cell.env, an own path, proposes",
  'deploy/cell/package.sh: TGZ="$DIR/dist/afk-cell-$VERSION.tgz"': "the package helm has just written into dist/, the set's own output; nothing at the pin",
  'deploy/cell/platform-images.sh: AFK="$(git -C "$DIR" rev-parse --show-toplevel)"': "builds the platform images, run by hand, never by a delivery",
  'deploy/cell/publish.sh:   TGZ="$DIR/dist/afk-cell-$VERSION.tgz"': "publish.sh is run by hand to publish a packaged chart, never by a delivery",
  'deploy/cell/sessions-kube-namespace.sh: "$(dirname "$0")/sessions-kube-read.sh" "$CTX" "$NS"': "makes a session's own namespace, run by hand, never by a delivery",
  'deploy/cell/version.sh: ROOT="$(cd "$DIR/../.." && pwd)"':
    "the repo's root, where version.sh counts the commits that set the take-down's chart version; a delivery runs it only through package.sh at the take-down, which cell.env, an own path, proposes",
};

/** Install scripts with no entry in the list, each with why: any other install script directly under deploy/ needs one, since a script with none reads only its directory at a pin move. */
const UNLISTED_INSTALLS: Record<string, string> = {
  "deploy/copy/install.sh": "the throwaway's install Job runs it from the commit's whole tree, never a set, and no delivery target names it",
};

/** One reach a file makes through its own directory: the line, and the path it names, or null where the read can't resolve it. */
interface Reach {
  line: string;
  to: string | null;
}

const DATA = /\.(ya?ml|tpl|json|sql|txt|md)$|(^|\/)\.helmignore$/;
/** A test file: no delivery runs one, so its own reaches are never a set's, and a reach into one fails. */
const TEST_FILE = /\.test\.m?[tj]s$/;
const CANONICAL_DIR = /^\s*(local\s+)?DIR="\$\(cd "\$\(dirname "\$0"\)" && pwd\)"\s*$/;
const OWN_DIR_PY = "os.path.dirname(os.path.abspath(__file__))";

/**
 * Each reach `text`, the file `file`, makes through its own directory: a
 * shell `$DIR/…`, a Python `os.path.join` on HERE or on `__file__`'s
 * directory with literal parts, and a relative import in .mts or .mjs,
 * each resolved to the path it names. A Python import reaches the module
 * where it sits beside the file, since Python puts a script's own directory
 * on its path unasked (AFK-11016), or in a directory the file puts on
 * `sys.path` in either form above, a line that reaches nothing itself
 * (AFK-11046); a module `exists` finds in neither is the standard
 * library's. Every other naming of its own directory is a reach of null,
 * so the read fails closed: `"$DIR"/…`, a `$DIR` path with a variable in
 * it, `${0%/*}`, a `cd` or `pushd` into it, a `git -C` into it, which reads
 * the repository it sits in, `sys.argv[0]`, `os.chdir`, any other use of
 * HERE or `__file__`, `import.meta`, `__dirname` and `__filename`; and so
 * is a file of a kind the read neither parses nor holds as data.
 */
function reachesIn(file: string, text: string, exists = (p: string) => existsSync(path.join(ROOT, p))): Reach[] {
  const here = path.posix.dirname(file);
  const to = (rest: string) => (/[$*`{}]/.test(rest) ? null : path.posix.normalize(`${here}/${rest}`).replace(/\/$/, ""));
  const lines = text.split("\n");
  const out: Reach[] = [];
  const shell = /\.(sh|bash)$/.test(file) || /^#!.*\b(ba)?sh\b/.test(lines[0] ?? "");
  if (shell) {
    for (const line of lines) {
      if (CANONICAL_DIR.test(line)) continue;
      if (/dirname\s+"?\$\{?0|BASH_SOURCE|\$\{0[%#]/.test(line) || /(^|[\s;(&|])(cd|pushd)\s+"?\$\{?DIR\b/.test(line)) out.push({ line, to: null });
      if (/\bgit\s+-C\s+"?\$\{?DIR\b/.test(line)) {
        out.push({ line, to: null });
        continue;
      }
      for (const m of line.matchAll(/\$\{?DIR\b\}?("\/)?((?:\/[^\s"'`;)|<>}]*)?)/g)) out.push({ line, to: m[1] ? null : to(m[2] || ".") });
    }
  } else if (file.endsWith(".py")) {
    const own = `(?:HERE|${OWN_DIR_PY.replace(/[().]/g, "\\$&")})`;
    const literal = (args: string) => {
      const parts = args.split(",").map((p) => /^\s*(["'])([^"']*)\1\s*$/.exec(p)?.[2] ?? null);
      return parts.every((p) => p !== null) ? to(parts.join("/")) : null;
    };
    const insert = new RegExp(`sys\\.path\\.insert\\(0, (?:${own}|os\\.path\\.join\\(\\s*${own}\\s*,([^()]*)\\))\\)`, "g");
    // The directories the file puts on sys.path, where its imports resolve.
    const onPath: string[] = [];
    for (const m of text.matchAll(insert)) {
      const d = m[1] === undefined ? here : literal(m[1]);
      if (d) onPath.push(d);
    }
    for (const line of lines) {
      if (/sys\.argv\[0\]|os\.chdir\(/.test(line)) out.push({ line, to: null });
      const imported = /^\s*import\s+(.+)$/.exec(line)?.[1].split(",").map((n) => n.trim().split(/\s/)[0]) ?? [/^\s*from\s+(\S+)\s+import\b/.exec(line)?.[1]].filter((n) => n !== undefined);
      for (const name of imported) {
        const relative = /^(\.+)(.*)$/.exec(name);
        if (relative) out.push({ line, to: to(`${"../".repeat(relative[1].length - 1)}${relative[2].split(".")[0]}`) });
        else {
          const top = name.split(".")[0];
          const at = [...new Set([here, ...onPath])].flatMap((d) => [`${d}/${top}.py`, `${d}/${top}`]).find(exists);
          if (at) out.push({ line, to: at });
        }
      }
      let rest = line.replace(`HERE = ${OWN_DIR_PY}`, "");
      for (const m of line.matchAll(insert)) {
        if (m[1] !== undefined && literal(m[1]) === null) out.push({ line, to: null });
        rest = rest.replace(m[0], "");
      }
      for (const m of rest.matchAll(new RegExp(`os\\.path\\.join\\(\\s*${own}\\s*,([^()]*)\\)`, "g"))) {
        out.push({ line, to: literal(m[1]) });
        rest = rest.replace(m[0], "");
      }
      if (/\bHERE\b|__file__/.test(rest)) out.push({ line, to: null });
    }
  } else if (/\.m[tj]s$/.test(file)) {
    for (const line of lines) {
      if (/import\.meta|__dirname|__filename/.test(line)) out.push({ line, to: null });
      for (const m of line.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.{1,2}\/[^"']+)["']/g)) out.push({ line, to: to(m[1]) });
    }
  } else if (!DATA.test(file)) {
    out.push({ line: "(a file of a kind this read doesn't parse)", to: null });
  }
  return out;
}

/**
 * Stand-ins for kubectl and helm. kubectl finds no internal CA issued yet,
 * and helm renders one ConfigMap per release and openbao-0's image, memory
 * limit and data claim. Each fails, as the real one does, on a file it is handed that isn't there (kubectl's `-f`,
 * `--filename` and `--from-file`, helm's absolute chart and `-f`/`--values`),
 * and logs every one under STAND_TREE.
 */
const bin = path.join(dir, "bin");
mkdirSync(bin);
const stand = (name: string, body: string) => {
  writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}`);
  chmodSync(path.join(bin, name), 0o755);
};
const NEED = `need() {
  [ "$1" = - ] && return 0
  case "$1" in "$STAND_TREE"/*) echo "$TOOL <tree>/\${1#"$STAND_TREE"/}" >> "$STAND_LOG" ;; esac
  [ -e "$1" ] || { echo "error: the path \\"$1\\" does not exist" >&2; exit 1; }
}
`;
stand(
  "kubectl",
  `TOOL=kubectl
${NEED}prev=
for a in "$@"; do
  case "$prev" in -f|--filename) need "$a" ;; --from-file) v=$a; [[ $v == *=* ]] && v=\${v#*=}; need "$v" ;; esac
  case "$a" in --filename=*) need "\${a#*=}" ;; --from-file=*) v=\${a#*=}; [[ $v == *=* ]] && v=\${v#*=}; need "$v" ;; esac
  prev=$a
done
case "$*" in *"get secret afk-internal-ca"*) echo 'Error from server (NotFound): secrets "afk-internal-ca" not found' >&2; exit 1 ;; esac
exit 0
`,
);
stand(
  "helm",
  `TOOL=helm
${NEED}prev=
for a in "$@"; do
  case "$prev" in -f|--values) need "$a" ;; *) case "$a" in /*) need "$a" ;; esac ;; esac
  case "$a" in --values=*) need "\${a#*=}" ;; esac
  prev=$a
done
while [ "$1" = --kube-context ]; do shift 2; done
case "$*" in
  "template openbao "*"--show-only templates/server-statefulset.yaml"*)
    printf 'kind: StatefulSet\\nspec:\\n  template:\\n    spec:\\n      containers:\\n        - name: openbao\\n          image: "openbao/openbao:2.7.1"\\n          resources:\\n            limits:\\n              memory: "1Gi"\\n  volumeClaimTemplates:\\n    - metadata:\\n        name: data\\n      spec:\\n        resources:\\n          requests:\\n            storage: 10Gi\\n' ;;
  template*) printf 'apiVersion: v1\\nkind: ConfigMap\\nmetadata:\\n  name: %s\\n' "$2" ;;
esac
exit 0
`,
);

/** The ids a hub on Azure names in hub.env, as fixtures. */
const AZURE = {
  AFK_KUBE_CONTEXT: "fixture",
  AFK_SUBSCRIPTION: "00000000-0000-0000-0000-000000000001",
  AFK_HUB_VALUES: "values.yaml",
  AFK_HUB_RG: "fixture-hub-rg",
  AFK_KEY_VAULT: "fixture-kv",
  AFK_TENANT_ID: "00000000-0000-0000-0000-000000000002",
  AFK_OPENBAO_CLIENT_ID: "00000000-0000-0000-0000-000000000003",
  AFK_SNAPSHOT_ACCOUNT: "fixturebackups",
  AFK_SNAPSHOT_CONTAINER: "backups",
  AFK_SNAPSHOT_PREFIX: "openbao/",
  AFK_DNS_ZONE: "afk.example",
  AFK_CERT_MANAGER_CLIENT_ID: "00000000-0000-0000-0000-000000000004",
};

/**
 * Each Job a set is carried to, with its script and the hub.env its
 * installation names, taking the branches that Job takes: the hub's on
 * Azure; the bundle's on the hub, with the cell's deliverer, minted
 * deliverers and a throwaway sandbox, so it reads providers.json; and on
 * staging, with staging's reader.
 */
const JOBS: { target: string; script: string; env: Record<string, string> }[] = [
  { target: "hub", script: "deploy/hub/install.sh", env: AZURE },
  {
    target: "hub-bundle",
    script: "deploy/cluster-base/install.sh",
    env: {
      ...AZURE,
      AFK_TERRAFORM_JOB_NAMESPACES: '"afk-terraform afk-sandbox"',
      AFK_TERRAFORM_STATE_NAMESPACES: '"afk-bootstrap-state"',
      AFK_CELL_DELIVERER: "true",
      AFK_DELIVERERS_MINTED: "true",
      AFK_DELIVERER_TOKENS: "false",
      AFK_THROWAWAY_NAMESPACES: '"afk-sandbox"',
      AFK_SANDBOX_PROXY_IP: "127.0.0.20",
      AFK_SANDBOX_MIRROR_IP: "127.0.0.21",
      AFK_SANDBOX_EGRESS_HOSTS: '"registry.example"',
    },
  },
  {
    target: "stg-hub-bundle",
    script: "deploy/cluster-base/install.sh",
    env: { ...AZURE, AFK_TERRAFORM_JOB_NAMESPACES: '"afk-terraform"', AFK_CELL_DELIVERER: "true", AFK_STAGING_READER: "true" },
  },
];

/** The tree a Job of `script` unpacks: the set's files copied from the checkout, less `drop`, tarred and untarred as jobCommand unpacks source.tgz. */
function setTree(script: string, paths: string[], name: string, drop: string[] = []): string {
  const packed = path.join(dir, `packed-${name}`);
  for (const f of paths.flatMap(filesOf).filter((f) => !drop.includes(f))) {
    mkdirSync(path.dirname(path.join(packed, f)), { recursive: true });
    cpSync(path.join(ROOT, f), path.join(packed, f));
  }
  const tgz = path.join(dir, `source-${name}.tgz`);
  execFileSync("tar", ["-czf", tgz, "-C", packed, script.split("/")[0]], { cwd: dir, timeout: SPAWN_MS });
  const source = path.join(dir, `work-${name}`, "source");
  mkdirSync(source, { recursive: true });
  execFileSync("tar", ["-xzf", tgz, "-C", source], { cwd: dir, timeout: SPAWN_MS });
  if (script === BUNDLE) fixtureSources(source, CHARTS);
  if (script === HUB) fixtureSources(source, CHARTS, { lists: HUB_LISTS });
  return source;
}

/**
 * The whole checkout as a bundle's run reads it (AFK-14793): deploy/
 * copied, with fixtureSources' lists, and every other top-level entry
 * linked, so its sources lists name the files CHARTS holds, as the set's do.
 */
function wholeTree(): string {
  const whole = path.join(dir, "whole");
  if (existsSync(whole)) return whole;
  mkdirSync(whole);
  for (const entry of readdirSync(ROOT).filter((e) => e !== ".git")) {
    if (entry === "deploy") cpSync(path.join(ROOT, entry), path.join(whole, entry), { recursive: true });
    else symlinkSync(path.join(ROOT, entry), path.join(whole, entry));
  }
  fixtureSources(whole, CHARTS);
  return whole;
}

/**
 * The script's diff run from `tree`, started as jobCommand starts it: in a
 * directory holding only the installation, named relative to it. Paths of
 * the tree and the working directory are written as <tree> and <repo>, so
 * two trees' runs compare.
 */
function diffFrom(tree: string, job: (typeof JOBS)[number], name: string, bins = bin) {
  const repo = path.join(dir, `repo-${name}`);
  mkdirSync(path.join(repo, "hub"), { recursive: true });
  writeFileSync(path.join(repo, "hub/hub.env"), Object.entries(job.env).map(([k, v]) => `${k}=${v}\n`).join(""));
  writeFileSync(path.join(repo, "hub/values.yaml"), "name: fixture\n");
  const log = path.join(dir, `stand-${name}.log`);
  writeFileSync(log, "");
  const r = spawnSync("bash", [path.join(tree, job.script), "hub"], {
    cwd: repo,
    encoding: "utf8",
    timeout: SPAWN_MS,
    env: {
      ...process.env,
      PATH: `${bins}:${process.env.PATH}`,
      ...(FETCHING.includes(job.script) ? { AFK_CHARTS_DIR: CHARTS } : {}),
      AFK_DELIVERY_MODE: "diff",
      AFK_DELIVERY_ID: `${job.target}@test`,
      STAND_TREE: tree,
      STAND_LOG: log,
    },
  });
  const plain = (s: string) => s.split(tree).join("<tree>").split(repo).join("<repo>");
  return { status: r.status, stdout: plain(r.stdout), stderr: plain(r.stderr), handed: readFileSync(log, "utf8") };
}

const setOf = (script: string) => SETS.find(([s]) => s === script)![1];
/** The bundle's script, whose runs take their charts from CHARTS, the fixture files both trees' sources lists name (AFK-14793). */
const BUNDLE = "deploy/cluster-base/install.sh";
/** The hub's script, whose runs take OpenBao's chart from CHARTS too (AFK-14803). */
const HUB = "deploy/hub/install.sh";
const FETCHING = [BUNDLE, HUB];
const CHARTS = path.join(dir, "charts");

describe("what a helm target's Job carries of afk (AFK-11016)", () => {
  it("names, for each script a Job runs and each no Job packs, paths the checkout has, the script's own among them", () => {
    const jobs = [...new Set(JOBS.map((j) => j.script))];
    for (const script of Object.keys(NO_JOB_SCRIPTS)) expect(jobs, `${script} is named as packed by no Job`).not.toContain(script);
    expect(SETS.map(([s]) => s).sort()).toEqual([...jobs, ...Object.keys(NO_JOB_SCRIPTS)].sort());
    const installs = readdirSync(path.join(ROOT, "deploy")).map((d) => `deploy/${d}/install.sh`).filter((f) => existsSync(path.join(ROOT, f)));
    expect(installs.filter((f) => !(f in UNLISTED_INSTALLS)).sort(), `every install script but ${Object.keys(UNLISTED_INSTALLS).join(", ")} has an entry in ${JOB_SOURCES}`).toEqual(SETS.map(([s]) => s).sort());
    for (const [script, paths] of SETS) {
      expect(inSet(script, paths), script).toBe(true);
      for (const p of paths) expect(existsSync(path.join(ROOT, p)), `${script}: ${p}`).toBe(true);
    }
  });

  it("holds every reach each set's files make, or knows why no read at the pin needs it", () => {
    const seen = new Map<string, number>();
    for (const [script, paths] of SETS) {
      const outside = outsideOf(paths, paths.flatMap(filesOf), (f) => readFileSync(path.join(ROOT, f), "utf8"), seen);
      expect(outside, `${script} reads ${paths.join(", ")} at the pin: add what these reach to its set in ${JOB_SOURCES}, or name why no read at the pin needs it`).toEqual([]);
    }
    // A line's reaches count once per set that carries it; each line is there once.
    for (const key of Object.keys(NO_PIN_REACHES)) {
      const [file, line] = [key.slice(0, key.indexOf(": ")), key.slice(key.indexOf(": ") + 2)];
      expect(readFileSync(path.join(ROOT, file), "utf8").split("\n").filter((l) => l === line), `${key}: no file makes this reach any longer, or makes it twice`).toHaveLength(1);
      expect(seen.get(key), key).toBeGreaterThan(0);
    }
  });

  for (const job of JOBS) {
    it(`runs ${job.script} for ${job.target} from its set as from the whole checkout`, () => {
      const tree = setTree(job.script, setOf(job.script), job.target);
      const whole = diffFrom(FETCHING.includes(job.script) ? wholeTree() : ROOT, job, `${job.target}-whole`);
      expect(whole.status, whole.stderr).toBe(0);
      expect(whole.handed).not.toBe("");
      const set = diffFrom(tree, job, `${job.target}-set`);
      expect(set.stderr).toBe(whole.stderr);
      expect(set.stdout).toBe(whole.stdout);
      expect(set.handed).toBe(whole.handed);
      expect(set.status).toBe(0);
    }, 2 * SPAWN_MS);
  }

  it("fails a bundle run whose set lacks a file only helm is handed, which a stand-in that exits 0 would pass", () => {
    const job = JOBS.find((j) => j.target === "hub-bundle")!;
    const drop = ["deploy/cluster-base/cert-manager-values.yaml"];
    const tree = setTree(job.script, setOf(job.script), "short", drop);
    const r = diffFrom(tree, job, "short");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(`error: the path "<tree>/${drop[0]}" does not exist`);
    const lax = path.join(dir, "lax");
    mkdirSync(lax);
    for (const name of ["kubectl", "helm"]) cpSync(path.join(bin, name), path.join(lax, name));
    writeFileSync(path.join(lax, "helm"), readFileSync(path.join(bin, "helm"), "utf8").replace(/^need\(\) \{$/m, "need() { return 0\n"));
    expect(diffFrom(tree, job, "short-lax", lax).status).toBe(0);
  }, 3 * SPAWN_MS);
});

describe("the static read of a set's reaches (AFK-11016)", () => {
  const one = (file: string, text: string) => reachesIn(file, text).map((r) => r.to);

  it("resolves the forms it reads to the paths they name", () => {
    expect(one("deploy/hub/install.sh", '. "$DIR/../delivery.sh"\nh template x "$DIR/chart"\n')).toEqual(["deploy/delivery.sh", "deploy/hub/chart"]);
    expect(one("deploy/hub/x.sh", 'bash "${DIR}/../cell/zot-copy.py"\n')).toEqual(["deploy/cell/zot-copy.py"]);
    expect(one("deploy/hub/x.sh", 'python3 -I "${AFK_MOVE_PY:-$DIR/openbao/move.py}"\n')).toEqual(["deploy/hub/openbao/move.py"]);
    // git -C into another directory reads nothing of the set's (deploy/hub/switch-gap.sh).
    expect(one("deploy/hub/x.sh", 'git -C "$INST" rev-parse --show-toplevel\n')).toEqual([]);
    expect(one("deploy/hub/x.sh", `DIR="$(cd "$(dirname "$0")" && pwd)"\n`)).toEqual([]);
    expect(one("deploy/hub/p.py", `HERE = ${OWN_DIR_PY}\nos.path.join(HERE, "..", "cell", "zot-copy.py")\n`)).toEqual(["deploy/cell/zot-copy.py"]);
    expect(one("deploy/hub/p.py", `open(os.path.join(${OWN_DIR_PY}, "snapshot.py"))\n`)).toEqual(["deploy/hub/snapshot.py"]);
    // A module beside the file is a reach, however it is imported; one that isn't there is the standard library's.
    const beside = (p: string) => ["deploy/cell/helper.py", "deploy/cell/pkg"].includes(p);
    expect(reachesIn("deploy/cell/z.py", "import json, helper as h\nfrom pkg.mod import x\n    import os\nfrom . import y\n", beside).map((r) => r.to)).toEqual(["deploy/cell/helper.py", "deploy/cell/pkg", "deploy/cell"]);
    // A directory on sys.path reaches nothing itself; an import resolves there where the module is, else it is the standard library's (AFK-11046).
    const has = (rel: string) => ["deploy/hub/zot_grow.py", "deploy/hub/volume_detach.py"].includes(rel);
    expect(reachesIn("deploy/hub/p.py", `import os, sys\nsys.path.insert(0, ${OWN_DIR_PY})\nimport volume_detach  # noqa\n`, has).map((r) => r.to)).toEqual(["deploy/hub/volume_detach.py"]);
    expect(
      reachesIn("deploy/cell/c.py", `sys.path.insert(0, os.path.join(${OWN_DIR_PY}, "..", "hub"))\nimport json, zot_grow, volume_detach as v\nfrom zot_grow import gb\nimport json\n`, has).map((r) => r.to),
    ).toEqual(["deploy/hub/zot_grow.py", "deploy/hub/volume_detach.py", "deploy/hub/zot_grow.py"]);
    // Without the directory on sys.path, the same import reaches nothing there.
    expect(reachesIn("deploy/cell/c.py", "import zot_grow\n", has)).toEqual([]);
    expect(one("deploy/cell/k.mts", 'import { a } from "../../cell-agent/release-verify.mts";\nconst b = await import("./b.mjs");\n')).toEqual(["cell-agent/release-verify.mts", "deploy/cell/b.mjs"]);
    expect(one("deploy/hub/values.yaml", "dir: $DIR/../x\n")).toEqual([]);
    expect(one("deploy/cell/chart/.helmignore", "*.tgz\n")).toEqual([]);
  });

  it("passes over a test file's own reaches, and fails a reach into one", () => {
    const files: Record<string, string> = { "deploy/cell/a.test.ts": "anything at all\n", "deploy/cell/b.sh": 'bash "$DIR/a.test.ts"\n', "deploy/cell/c.sh": 'bash "$DIR/b.sh"\n' };
    expect(outsideOf(["deploy/cell"], Object.keys(files), (f) => files[f], new Map())).toEqual(['deploy/cell/b.sh: bash "$DIR/a.test.ts" → deploy/cell/a.test.ts']);
  });

  it("fails closed on every form it doesn't resolve", () => {
    for (const [file, text] of [
      ["deploy/hub/x.sh", 'cat "$DIR"/../cell/x\n'],
      ["deploy/hub/x.sh", 'cat "$DIR/../$NAME"\n'],
      ["deploy/hub/x.sh", 'HERE="${0%/*}"\n'],
      ["deploy/hub/x.sh", 'D=$(dirname "${BASH_SOURCE[0]}")\n'],
      ["deploy/hub/x.sh", 'cd "$DIR/.." && cat x\n'],
      ["deploy/hub/x.sh", 'pushd "$DIR" >/dev/null\n'],
      ["deploy/hub/x.sh", 'git -C "$DIR" rev-parse\n'],
      ["deploy/hub/x.sh", 'AFK="$(git -C "$DIR" rev-parse --show-toplevel)"\n'],
      ["deploy/hub/p.py", "sys.path.insert(0, os.path.join(HERE, name))\n"],
      ["deploy/cell/chart/templates/x.gotmpl", "{{ .Values.x }}\n"],
      ["deploy/hub/p.py", 'Path(HERE).parent / "cell"\n'],
      ["deploy/hub/p.py", "root = os.path.dirname(__file__)\n"],
      ["deploy/hub/p.py", "os.path.join(HERE, name)\n"],
      ["deploy/hub/p.py", "me = sys.argv[0]\n"],
      ["deploy/hub/p.py", "os.chdir(somewhere)\n"],
      ["deploy/cell/k.mts", "const here = new URL('.', import.meta.url);\n"],
      ["deploy/cell/k.mjs", "const here = __dirname;\n"],
      ["deploy/cell/k.mjs", "const me = __filename;\n"],
      ["deploy/hub/tool.rb", "puts 1\n"],
    ]) {
      expect(one(file, text), `${file}: ${text}`).toContain(null);
    }
  });
});

describe("the list as a hub reads it at the commit a pin names (AFK-11016)", () => {
  const repo = path.join(dir, "afk");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", timeout: SPAWN_MS }).trim();
  const commit = (files: Record<string, string>) => {
    for (const [f, body] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
      writeFileSync(path.join(repo, f), body);
    }
    git("add", "-A");
    git("-c", "user.email=s@afk.invalid", "-c", "user.name=session", "commit", "-qm", "c");
    return git("rev-parse", "HEAD");
  };
  mkdirSync(repo);
  git("init", "-q", "-b", "main");
  const unlisted = commit({ "deploy/hub/install.sh": "#!/bin/sh\n", "deploy/delivery.sh": "\n" });
  const listed = commit({ [JOB_SOURCES]: JSON.stringify({ "deploy/hub/install.sh": ["deploy/delivery.sh", "deploy/hub"] }) });
  const broken = commit({ [JOB_SOURCES]: "{ not json" });

  it("gives the script's entry where the commit lists one", async () => {
    expect(await jobSourcePaths(repo, listed, "deploy/hub/install.sh")).toEqual({ paths: ["deploy/delivery.sh", "deploy/hub"], listed: true });
  });

  it("falls back to the script's top directory at a commit with no list, as every Job carried before it", async () => {
    expect(await jobSourcePaths(repo, unlisted, "deploy/hub/install.sh")).toEqual({ paths: ["deploy"], listed: false });
  });

  it("refuses a script the list doesn't name, a list it can't parse, and a commit it can't read, naming the file", async () => {
    await expect(jobSourcePaths(repo, listed, "deploy/cell/install.sh")).rejects.toThrow(`${JOB_SOURCES} at ${listed.slice(0, 12)} names nothing for deploy/cell/install.sh`);
    await expect(jobSourcePaths(repo, broken, "deploy/hub/install.sh")).rejects.toThrow(`${JOB_SOURCES} isn't JSON`);
    await expect(jobSourcePaths(repo, "f".repeat(40), "deploy/hub/install.sh")).rejects.toThrow(`reading ${JOB_SOURCES} at ffffffffffff failed`);
  });

  it("refuses an entry that isn't a list of the repo's own paths, and passes over a key a later afk adds under $", () => {
    expect(() => parseJobSources('{"deploy/hub/install.sh": ["../etc"]}')).toThrow("not a list of the repo's paths");
    expect(() => parseJobSources('{"deploy/hub/install.sh": []}')).toThrow("not a list of the repo's paths");
    expect(() => parseJobSources("[]")).toThrow("isn't a map");
    expect(parseJobSources('{"$later": {"any": 1}, "deploy/hub/install.sh": ["deploy/hub"]}')).toEqual({ "deploy/hub/install.sh": ["deploy/hub"] });
  });
});
