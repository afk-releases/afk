/**
 * The guard Verification standard 1.1 asks for (AFK-2436): a check that
 * declares no paths, so runs on every landing, and fails where a check that
 * declares its paths (`paths:` in `.afk/checks.yaml`, AFK-2435) reads a file
 * outside them by an import or an include glob. It holds a check's `key:`
 * (AFK-4128) the same way (AFK-4130): a key too narrow serves a stale output,
 * so a keyed check that reads a file its key's globs don't name fails it.
 * Only the checks file and the lockfiles, which every key folds in already,
 * stand outside a key; `shared:` doesn't, since no key reads it. A check the lander skips was
 * never run, so its declaration has to cover everything it reads, or a change
 * it never saw lands. This chooses no check: which run is still read from the
 * diff alone (`checksToRun`).
 *
 *   npx tsx scripts/check-reach.mts        # the `reach` check
 *
 * What a check reads is read the way its command reads it, by the reader
 * `READERS` names for it:
 * - a typecheck: the program its tsconfig makes, which is every file its
 *   include globs match and every file those import, and the configs it extends;
 * - scripts/typecheck.mjs (AFK-8638): the script, and each program it runs
 *   for the name its command gives, read as a typecheck's above;
 * - a vitest project: what its test files, setup files and global setup load
 *   at run time, by the app's compiler options, and the configs that decide
 *   it, leaving out a file reached only through types (AFK-8351);
 * - a node program (`node --import tsx <script>`, AFK-4130): the program its
 *   script makes, by the app's compiler options, with the scripts it runs in
 *   child processes of its own, each named as a root, since a spawn is no import;
 * - Terraform's tests over a directory of modules: each module with a tests/
 *   directory, all its files, and every module a local `source` names, in a
 *   module's own files or a test file's `module` block, followed in turn;
 * - a provider install from lock files (`sh <script> <dir>...`, AFK-5108):
 *   the script, and every .terraform.lock.hcl under the directories it names;
 * - a shell script that fetches (`sh <script> <arg>...`, AFK-7448): the
 *   script and the files it opens, named beside it here, since nothing reads
 *   a shell script's opens.
 * A literal `import()` counts, as TypeScript resolves it. A file a test opens
 * at run time is the Verify's to read for, as the standard says. A check that
 * declares paths or a key with no reader here fails the guard, since nothing
 * could say what it reads.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { CHECKS_PATH, parseChecks } from "../src/lib/checks.ts";
import { gatingChecks } from "../src/lib/landing-checks.ts";
import { isLockfile } from "../src/lib/landing-findings.ts";
import { pathMatcher } from "../src/lib/path-match.ts";
import { PROGRAMS } from "./typecheck.mjs";

/** How the guard reads what a check reads: a typecheck's tsconfig, a vitest project by name, or the Terraform modules under a directory. */
export type Reader = { tsconfig: string } | { typecheck: { name: string; tsconfigs: string[] } } | { vitest: string; opens?: string[]; spawns?: string[]; runner?: string } | { terraform: string } | { node: string[] } | { locks: { script: string; dirs: string[] } } | { sh: { script: string; args: string[]; opens: string[] } };

/** Each of afk's checks that declares paths or a key, by name, and how to read what it reads. */
export const READERS: Record<string, Reader> = {
  types: { typecheck: { name: "app", tsconfigs: PROGRAMS.app } },
  "mac-types": { typecheck: { name: "mac", tsconfigs: PROGRAMS.mac } },
  // The app project, through the script that chooses which of its files a landing's change reaches
  // (AFK-11886): the script's own program, and the read map, edges and fall-back list it reads beside, with
  // reach.mjs, which its graph imports by a computed path, and the checks file for every check's hands_back:.
  suite: { vitest: "app", runner: "scripts/suite-select/run.mts", opens: ["scripts/suite-select/reads.json", "scripts/suite-select/edges.json", "scripts/suite-select/fallback.json", "plugin/afk/skills/improve-codebase-architecture/reach.mjs", ".afk/checks.yaml"] },
  // What its tests open and run beside their imports (AFK-8351), read from a whole run's file reads and
  // child processes on 24 Nov 2026: the setup scripts and snapshot setup-mac.test.ts pins, the files
  // journey-kit-agent.test.ts reads, the driving kit journey-script.test.ts runs, the migrations the
  // PGlite pool applies and the pool script the global setup spawns, and the json reporter vitest loads.
  "mac-suite": {
    vitest: "mac",
    spawns: ["src/test-pglite-pool.ts"],
    opens: ["mac-agent", "src/lib/clip-core.ts", "src/lib/clip-layout.ts", "src/lib/job-compose.ts", "src/lib/store/pg-migrations", "scripts/setup-mac.sh", "scripts/setup-mac-host.sh", "scripts/mac-host-upkeep.sh", "scripts/__snapshots__/setup-mac.test.ts.snap", "plugin/afk/driving", "scripts/vitest-json-report.mts"],
  },
  // What its command and tests open beside their imports (AFK-8351), read the same way: kube-api.sh's
  // fetches, the cell chart its tests render, the cluster-base files and delivery.sh that
  // staging-restarter.kube.test.ts runs install.sh over, and the json reporter.
  kube: {
    vitest: "kube",
    opens: ["scripts/kube-api.sh", "scripts/helm-bin.sh", "scripts/check-fetch.sh", "deploy/integration/chart/values.yaml", "deploy/cell/chart", "deploy/cluster-base", "deploy/delivery.sh", "examples/vm/system/admission.yaml", "scripts/vitest-json-report.mts"],
  },
  // The chart tests (AFK-6789), which also render and run what reach can't see: its paths name those.
  charts: { vitest: "charts" },
  terraform: { terraform: "deploy/terraform/modules" },
  "terraform-providers": { locks: { script: "deploy/terraform/providers.sh", dirs: ["deploy/terraform/modules", "examples/aws"] } },
  // What it opens besides itself: helm's fetch (AFK-8937), the fetch it runs each download through, and the two agent-sandbox pins.
  "kube-bins": { sh: { script: "scripts/kube-api.sh", args: ["/cache/kube-api"], opens: ["scripts/helm-bin.sh", "scripts/check-fetch.sh", "deploy/cluster-base/install.sh", "deploy/integration/chart/values.yaml"] } },
};

/** Whether a check's command is the one its reader reads: the same tsconfig, the same project. */
export function commandMatches(reader: Reader, wrapped: string): boolean {
  // afk's checks run their commands through scripts/cpu-use.sh (AFK-4325), which reads nothing of the tree.
  const run = /^sh scripts\/cpu-use\.sh '([^']*)'$/.exec(wrapped)?.[1] ?? wrapped;
  if ("node" in reader) {
    const script = reader.node[0].replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");
    return new RegExp(`\\bnode\\b[^&|;]*--import[= ]+tsx\\s+${script}(\\s|$)`).test(run);
  }
  // Anchored at the command's end, so a run naming more directories than the reader reads none of theirs.
  if ("locks" in reader) return run.endsWith(`sh ${[reader.locks.script, ...reader.locks.dirs].join(" ")}`);
  if ("sh" in reader) return run.endsWith(`sh ${[reader.sh.script, ...reader.sh.args].join(" ")}`);
  if ("terraform" in reader) {
    const dir = path.normalize(reader.terraform).replace(/\/$/, "");
    return /\bterraform\b[^&|;]*\btest\b/.test(run) && run.includes(`${dir}/*/`);
  }
  if ("typecheck" in reader) return new RegExp(`\\bnode\\s+scripts/typecheck\\.mjs\\s+${reader.typecheck.name}(\\s|$)`).test(run);
  if ("vitest" in reader) return reader.runner ? runnerMatches(reader.runner, run) : projectMatches(reader.vitest, run);
  const named = [...run.matchAll(/\btsc\b[^&|;]*?(?:-p|--project)[= ]+(\S+)/g)].map((m) => path.normalize(m[1]));
  if (!/\btsc\b/.test(run)) return false;
  return reader.tsconfig === "tsconfig.json" ? named.length === 0 || named.every((n) => n === "tsconfig.json") : named.length > 0 && named.every((n) => n === path.normalize(reader.tsconfig));
}

/** Whether a command runs vitest on that project alone. */
function projectMatches(project: string, run: string): boolean {
  const projects = [...run.matchAll(/--project[= ]+(\S+)/g)].map((m) => m[1]);
  return /\bvitest\b/.test(run) && projects.length === 1 && projects[0] === project;
}

/** Whether a command runs the script that runs vitest on a project (AFK-11886): the script names the project, so the command names none. */
function runnerMatches(runner: string, run: string): boolean {
  const script = runner.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");
  return new RegExp(`\\bnode\\b[^&|;]*--import[= ]+tsx\\s+${script}(\\s|$)`).test(run) && !/--project\b/.test(run);
}

/** A path under the repo that a check can be said to read: not a dependency's, not a build's. */
function ofRepo(root: string, file: string): string | null {
  const rel = path.relative(root, path.resolve(file)).split(path.sep).join("/");
  if (rel.startsWith("../") || path.isAbsolute(rel)) return null;
  if (/(^|\/)node_modules\//.test(rel) || rel.startsWith(".next/")) return null;
  return rel;
}

/** A tsconfig and every config it extends that is the repo's own. */
function configChain(root: string, config: string): string[] {
  const out: string[] = [];
  let at: string | null = path.resolve(root, config);
  while (at) {
    out.push(at);
    const { config: raw } = ts.readConfigFile(at, ts.sys.readFile);
    const ext: unknown = raw?.extends;
    at = typeof ext === "string" && ext.startsWith(".") ? path.resolve(path.dirname(at), ext.endsWith(".json") ? ext : `${ext}.json`) : null;
  }
  return out;
}

function parsedConfig(root: string, config: string): ts.ParsedCommandLine {
  const parsed = ts.getParsedCommandLineOfConfigFile(path.resolve(root, config), {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (d) => {
      throw new Error(ts.flattenDiagnosticMessageText(d.messageText, "\n"));
    },
  });
  if (!parsed) throw new Error(`${config} could not be read`);
  return parsed;
}

/** A file of a dependency's or TypeScript's own lib, which can import nothing of the repo. */
function notOurs(root: string, file: string): boolean {
  const rel = path.relative(root, path.resolve(file)).split(path.sep).join("/");
  return rel.startsWith("../") || path.isAbsolute(rel) || /(^|\/)node_modules\//.test(rel);
}

/**
 * A repo file as only what makes a program take in more: its imports, `import()`s,
 * re-exports, `require()`s where it is JavaScript, and its triple-slash references,
 * as TypeScript's own scanner (`preProcessFile`) reads them. A JSON file has none.
 */
export function importsOnly(text: string, fileName: string): string {
  if (/\.json$/i.test(fileName)) return "";
  const info = ts.preProcessFile(text, true, /\.[cm]?jsx?$/i.test(fileName));
  const q = (s: string) => JSON.stringify(s);
  return [
    ...info.referencedFiles.map((r) => `/// <reference path=${q(r.fileName)} />`),
    ...info.typeReferenceDirectives.map((r) => `/// <reference types=${q(r.fileName)} />`),
    ...info.libReferenceDirectives.map((r) => `/// <reference lib=${q(r.fileName)} />`),
    ...info.importedFiles.map((r) => `import ${q(r.fileName)};`),
  ].join("\n");
}

/** The literal first argument of a call, where it is a string. */
function literalArg(call: ts.CallExpression): string | null {
  const [first] = call.arguments;
  return first && ts.isStringLiteralLike(first) ? first.text : null;
}

/** vitest's own calls that load a module at run time by its path: a mock without a factory loads it to mock it, and the others say so. */
const VI_LOADS = new Set(["mock", "doMock", "importActual", "importMock"]);

/**
 * A repo file as only the imports that run once vitest has compiled it
 * (AFK-8351): what `importsOnly` reads, less what compiling erases. `import
 * type` and `export type … from` go, and so does an import or export-from
 * whose every named binding is marked `type` with no default or namespace
 * beside it, since afk's tsconfig sets no verbatimModuleSyntax and both
 * TypeScript and vitest's transform drop it whole. `import("x")` in a type
 * position (`typeof import("x")`) and triple-slash references are types
 * alone. Every other import, export-from and literal `import()` counts, an
 * import of a binding used only as a type among them, which the transform
 * may drop too; so does a literal path handed to `vi.mock`, `vi.doMock`,
 * `vi.importActual` or `vi.importMock`. A JavaScript file is read as
 * `importsOnly` reads it, `require()`s and all, less its references.
 */
export function runtimeImportsOnly(text: string, fileName: string): string {
  if (/\.json$/i.test(fileName)) return "";
  if (/\.[cm]?jsx?$/i.test(fileName)) return importsOnly(text, fileName).split("\n").filter((l) => !l.startsWith("///")).join("\n");
  const file = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false);
  const out: string[] = [];
  const allTypes = (els: readonly (ts.ImportSpecifier | ts.ExportSpecifier)[]) => els.length > 0 && els.every((e) => e.isTypeOnly);
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const clause = node.importClause;
      const erased = clause && (clause.isTypeOnly || (!clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings) && allTypes(clause.namedBindings.elements)));
      if (!erased) out.push(node.moduleSpecifier.text);
      return;
    }
    if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
        const erased = node.isTypeOnly || (node.exportClause && ts.isNamedExports(node.exportClause) && allTypes(node.exportClause.elements));
        if (!erased) out.push(node.moduleSpecifier.text);
      }
      return;
    }
    if (ts.isImportEqualsDeclaration(node)) {
      if (!node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteralLike(node.moduleReference.expression)) out.push(node.moduleReference.expression.text);
      return;
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const loads =
        callee.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "vi" && VI_LOADS.has(callee.name.text));
      const spec = loads ? literalArg(node) : null;
      if (spec !== null) out.push(spec);
    }
    // A type says nothing that runs, so nothing under one is read.
    if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return;
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out.map((s) => `import ${JSON.stringify(s)};`).join("\n");
}

/**
 * Every file a TypeScript program over `rootNames` takes in: the roots and all
 * they import. Only names and imports matter here, so a dependency's file and
 * TypeScript's libs are taken in empty, since what they import is never the
 * repo's, and a repo file as its imports alone. Parsing them whole held about
 * 850 MB of syntax per program and took `reach` to its container's limit
 * (AFK-2935). With `runtime`, a repo file is the imports that run alone
 * (`runtimeImportsOnly`), so a file reached only through types is left out.
 */
export function programFiles(root: string, rootNames: string[], options: ts.CompilerOptions, runtime = false): string[] {
  const opts = { ...options, noEmit: true, incremental: false, tsBuildInfoFile: undefined };
  const host = ts.createCompilerHost(opts);
  const read = runtime ? runtimeImportsOnly : importsOnly;
  host.getSourceFile = (fileName, version) => {
    const text = host.readFile(fileName);
    if (text === undefined) return undefined;
    return ts.createSourceFile(fileName, notOurs(root, fileName) ? "" : read(text, fileName), version);
  };
  const program = ts.createProgram({ rootNames, options: opts, host });
  return program.getSourceFiles().map((f) => f.fileName);
}

/** What a typecheck by `config` reads: its program and the configs that make it. */
export function tsconfigReads(root: string, config: string): string[] {
  const parsed = parsedConfig(root, config);
  return [...configChain(root, config), ...programFiles(root, parsed.fileNames, parsed.options)];
}

type Vitest = Awaited<ReturnType<(typeof import("vitest/node"))["createVitest"]>>;

/** One vitest over the repo's `projects`, for every vitest reader to share: each instance holds about 400 MB the process never hands back (AFK-2935). */
export async function openVitest(root: string, projects: string[]): Promise<Vitest> {
  const { createVitest } = await import("vitest/node");
  return createVitest("test", { root, config: path.join(root, "vitest.config.mts"), project: projects, watch: false }, {}, {});
}

/**
 * What a vitest project reads: its tests, setup and global setup, all they
 * load at run time, and its configs. A file reached only through types is
 * left out (AFK-8351): vitest erases a type-only import, so a change to such a
 * file changes nothing the project runs, and the typecheck that reads it
 * whole declares it.
 */
export async function vitestReads(root: string, project: string, vitest: Vitest): Promise<string[]> {
  const configFile = path.join(root, "vitest.config.mts");
  const p = vitest.projects.find((x) => x.name === project);
  if (!p) throw new Error(`vitest has no project "${project}"`);
  // Without Vite's module runner, node's own import loads a file, and nothing here says what it erases.
  if ((p.config.experimental as { viteModuleRunner?: boolean } | undefined)?.viteModuleRunner === false) throw new Error(`vitest's "${project}" project turns Vite's module runner off, so what it loads at run time can't be read from its imports`);
  const tests = (await vitest.globTestSpecifications()).filter((s) => s.project.name === project).map((s) => s.moduleId);
  if (tests.length === 0) throw new Error(`vitest's "${project}" project has no tests`);
  const setup = [...[p.config.setupFiles].flat(), ...[p.config.globalSetup].flat()].filter((f): f is string => typeof f === "string");
  const options = parsedConfig(root, "tsconfig.json").options;
  return [configFile, ...configChain(root, "tsconfig.json"), ...programFiles(root, [configFile, ...tests, ...setup], options, true)];
}

/** The compiler options under which a type-only import still loads its module, so the run-time read would miss it. */
const KEEPS_IMPORTS = ["verbatimModuleSyntax", "preserveValueImports", "importsNotUsedAsValues"];

/** Every tsconfig*.json under `root` but a dependency's or a build's. */
function tsconfigsUnder(root: string, dir = root): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) return e.name === "node_modules" || e.name === ".git" || e.name === ".next" ? [] : tsconfigsUnder(root, path.join(dir, e.name));
    return e.isFile() && /^tsconfig.*\.json$/.test(e.name) ? [path.join(dir, e.name)] : [];
  });
}

/**
 * Where a vitest reader's run-time read can't hold (AFK-8351): a tsconfig
 * that keeps a type-only import's load, as `verbatimModuleSyntax`,
 * `preserveValueImports` or `importsNotUsedAsValues` do, since Vite's
 * transform reads the tsconfig nearest each file. One line each.
 */
export function erasureProblems(root: string): string[] {
  return tsconfigsUnder(root).flatMap((f) => {
    const { config } = ts.readConfigFile(f, ts.sys.readFile);
    const opts = (config?.compilerOptions ?? {}) as Record<string, unknown>;
    const rel = path.relative(root, f).split(path.sep).join("/");
    return KEEPS_IMPORTS.filter((k) => k in opts).map((k) => `${rel} sets ${k}, so an import the vitest readers leave out as type-only may still load: take it out, or read vitest projects as their whole program`);
  });
}

/** What a node program reads (AFK-4130): its roots' program by the app's compiler options, and the configs that decide it. */
export function nodeReads(root: string, roots: string[]): string[] {
  const options = parsedConfig(root, "tsconfig.json").options;
  return [...configChain(root, "tsconfig.json"), ...programFiles(root, roots.map((r) => path.resolve(root, r)), options)];
}

/** Every file under `dir`, but Terraform's own working data. */
function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const at = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === ".terraform" ? [] : filesUnder(at);
    return e.isFile() ? [at] : [];
  });
}

/** What a provider install from lock files reads (AFK-5108): its script, and each .terraform.lock.hcl under its directories. */
export function locksReads(root: string, script: string, dirs: string[]): string[] {
  const locks = dirs.flatMap((d) => (existsSync(path.resolve(root, d)) ? filesUnder(path.resolve(root, d)) : [])).filter((f) => path.basename(f) === ".terraform.lock.hcl");
  return [path.resolve(root, script), ...locks];
}

/** The local module sources a Terraform file names: `./` and `../` paths, never a registry's or a repo's. */
export function localSources(text: string): string[] {
  return [...text.matchAll(/^\s*source\s*=\s*"(\.\.?\/[^"]*)"/gm)].map((m) => m[1]);
}

/**
 * What `terraform test` reads over the modules under `dir`: each module with
 * a tests/ directory, all its files, and every module a local source names,
 * followed in turn. A module's sources resolve from its own directory, and a
 * test file's from the module under test, as Terraform resolves them.
 */
export function terraformReads(root: string, dir: string): string[] {
  const base = path.resolve(root, dir);
  const tested = existsSync(base) ? readdirSync(base).map((n) => path.join(base, n)).filter((m) => statSync(m).isDirectory() && existsSync(path.join(m, "tests"))) : [];
  if (tested.length === 0) throw new Error(`${dir} holds no module with a tests/ directory`);
  const reads = new Set<string>();
  const seen = new Set<string>();
  const follow = (from: string, text: string) => {
    for (const s of localSources(text)) visit(path.resolve(from, s));
  };
  // A sourced module is its directory's own .tf files, and what they source.
  const visit = (mod: string) => {
    if (seen.has(mod)) return;
    seen.add(mod);
    if (!existsSync(mod)) {
      reads.add(mod);
      return;
    }
    for (const n of readdirSync(mod)) {
      const f = path.join(mod, n);
      if (!/\.tf(\.json)?$/.test(n) || !statSync(f).isFile()) continue;
      reads.add(f);
      follow(mod, readFileSync(f, "utf8"));
    }
  };
  for (const mod of tested) {
    seen.add(mod);
    for (const f of filesUnder(mod)) {
      reads.add(f);
      if (/\.tf(test\.hcl|\.json)?$/.test(f)) follow(f.endsWith(".tftest.hcl") ? mod : path.dirname(f), readFileSync(f, "utf8"));
    }
  }
  return [...reads];
}

/** The files of `reads` that a check declaring `paths` may not read: outside them, `shared:`, the checks file and lockfiles. */
export function reachPast(reads: string[], paths: string[], shared: string[]): string[] {
  const within = pathMatcher(paths);
  const anyShared = shared.length > 0 ? pathMatcher(shared) : () => false;
  return [...new Set(reads)].filter((p) => !(p === CHECKS_PATH || isLockfile(p) || within(p) || anyShared(p))).sort();
}

const NAMED = 20;

/** What a vitest check reads beside its project: the scripts its tests spawn, the files they open, and the script that runs it (AFK-11886). */
function besideVitest(root: string, reader: Extract<Reader, { vitest: string }>): string[] {
  return [
    ...(reader.spawns ?? []).flatMap((s) => programFiles(root, [path.resolve(root, s)], parsedConfig(root, "tsconfig.json").options, true)),
    ...(reader.opens ?? []).map((f) => path.resolve(root, f)),
    ...(reader.runner ? nodeReads(root, [reader.runner]) : []),
  ];
}

/** How a reader's command reads, for a line saying it doesn't match. */
function readerWords(reader: Reader): string {
  if ("vitest" in reader) return reader.runner ? `node --import tsx ${reader.runner}, running vitest --project ${reader.vitest}` : `vitest --project ${reader.vitest}`;
  if ("terraform" in reader) return `terraform test over ${reader.terraform}/*/`;
  if ("node" in reader) return `node --import tsx ${reader.node[0]}`;
  if ("locks" in reader) return `sh ${[reader.locks.script, ...reader.locks.dirs].join(" ")}`;
  if ("sh" in reader) return `sh ${[reader.sh.script, ...reader.sh.args].join(" ")}`;
  if ("typecheck" in reader) return `node scripts/typecheck.mjs ${reader.typecheck.name}`;
  return `tsc by ${reader.tsconfig}`;
}

/** The guard over a repo at `root`: a line per check that declares paths or a key, and whether every one holds. */
export async function guard(root: string, readers: Record<string, Reader> = READERS): Promise<{ ok: boolean; lines: string[] }> {
  const file = parseChecks(readFileSync(path.join(root, CHECKS_PATH), "utf8"));
  const lines: string[] = [];
  let ok = true;
  const declaring = gatingChecks(file).filter((c) => c.paths || c.key);
  if (declaring.length === 0) return { ok, lines: ["no check declares paths, so every check runs on every landing"] };
  const projects = declaring.flatMap((c) => {
    const r = readers[c.name];
    return r && "vitest" in r ? [r.vitest] : [];
  });
  const past = (check: string, what: string, globs: string[], files: string[]) => {
    ok = false;
    const named = files.slice(0, NAMED).map((p) => `  ${p}`);
    if (files.length > NAMED) named.push(`  and ${files.length - NAMED} more`);
    lines.push(
      what === "paths"
        ? `${check} reads ${files.length} files outside its paths (${globs.join(", ")}). Declare them, put what decides them in shared:, or stop it reading them:`
        : `${check} reads ${files.length} files its key doesn't name (${globs.join(", ")}), so a change to them would serve a stale output. Name them in its key, or stop it reading them:`,
      ...named,
    );
  };
  let vitest: Vitest | undefined;
  if (projects.length > 0) {
    const problems = erasureProblems(root);
    if (problems.length > 0) {
      ok = false;
      lines.push(...problems);
    }
  }
  try {
    for (const check of declaring) {
      const declares = check.paths ? "declares paths" : "declares a key";
      const reader = readers[check.name];
      if (!reader) {
        ok = false;
        lines.push(`${check.name} ${declares}, and nothing here can say what it reads: give it a reader in scripts/check-reach.mts, or declare ${check.paths ? "no paths" : "no key"}`);
        continue;
      }
      if (!commandMatches(reader, check.run ?? "")) {
        ok = false;
        lines.push(`${check.name} ${declares}, and its command isn't the one its reader reads (${readerWords(reader)}): make them agree`);
        continue;
      }
      const raw =
        "vitest" in reader
          ? [...(await vitestReads(root, reader.vitest, (vitest ??= await openVitest(root, projects)))), ...besideVitest(root, reader)]
          : "terraform" in reader
            ? terraformReads(root, reader.terraform)
            : "node" in reader
              ? nodeReads(root, reader.node)
              : "locks" in reader
                ? locksReads(root, reader.locks.script, reader.locks.dirs)
                : "sh" in reader
                  ? [reader.sh.script, ...reader.sh.opens].map((f) => path.resolve(root, f))
                  : "typecheck" in reader
                    ? [path.resolve(root, "scripts/typecheck.mjs"), ...reader.typecheck.tsconfigs.flatMap((c) => tsconfigReads(root, c))]
                    : tsconfigReads(root, reader.tsconfig);
      const reads = [...new Set(raw.map((f) => ofRepo(root, f)).filter((f): f is string => f !== null))];
      const outsidePaths = check.paths ? reachPast(reads, check.paths, file.shared) : [];
      // A key folds in the checks file and the lockfiles, and nothing of shared: (AFK-4128).
      const outsideKey = check.key ? reachPast(reads, check.key, []) : [];
      if (outsidePaths.length > 0) past(check.name, "paths", check.paths!, outsidePaths);
      if (outsideKey.length > 0) past(check.name, "key", check.key!, outsideKey);
      if (outsidePaths.length === 0 && outsideKey.length === 0) lines.push(`${check.name}: reads ${reads.length} files of the repo, all within its ${[check.paths && "paths", check.key && "key"].filter(Boolean).join(" and ")}`);
    }
  } finally {
    await vitest?.close();
  }
  return { ok, lines };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { ok, lines } = await guard(process.cwd());
  for (const line of lines) console.log(line);
  process.exit(ok ? 0 : 1);
}
