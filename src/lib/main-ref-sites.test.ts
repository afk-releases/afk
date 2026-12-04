import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * Nothing in server code names a repo's main by hand (rule 2.8, AFK-2617).
 *
 * Which branch is a repo's main is decided once, in `main-ref.ts`: what
 * afk's remote's bare repo names as its HEAD, read through `mainRefOf` or
 * `mainNameOf`. A repo whose main is `master` has landed through the lander
 * since 9 Sep 2026, and every site that wrote `refs/heads/main` by hand
 * refused its commits as not on main or read nothing for it. So this fails
 * on code under `src/` outside a test that writes main into a string git
 * could be handed:
 *
 * - **`refs/heads/main`** anywhere in a string or template, a whole ref or a
 *   ref's start (`refs/heads/main^{commit}`, `refs/heads/main:<path>`).
 * - **main by its short name with a git suffix**: `main^…`, `main~…`,
 *   `main@{…}`, `main:<path>`, a range (`main..x`, `x..main`), `HEAD:main`,
 *   `origin/main` and `--branch main` within one string. A template part
 *   ending `main:` before a `${…}` counts as `main:<path>`.
 * - **a bare `"main"`** where a value goes on to something else: an element
 *   of an array (git's arguments), an argument of a call, the right of `??`
 *   or `||`, a parameter's default, a branch of a conditional, a return, a
 *   variable's initializer. A comparison (`version === "main"`), a property
 *   (`{ ref: "main" }`) and a type are words, not values handed on, and pass;
 *   a word a tool argument takes for main is `MAIN_WORD`, resolved through
 *   `mainRefOf` before git sees it.
 *
 * What it misses, so a Verify reads for them: a ref built from a variable
 * (`refs/heads/${branch}` where `branch` was set to main far away, or a
 * name joined from parts), main named in a non-TypeScript file under `src/`,
 * and `"main"` stored in a property and handed to git later. Each such site
 * found joins this file's forms or is fixed.
 *
 * `ALLOWED` lists the files that name main by hand for another fact, by how
 * many sites each has and why. It only shrinks: a file with more sites than
 * listed fails, and so does one with fewer, so its entry is cut to match
 * (rule 1.1.4).
 */

const ROOT = path.resolve(__dirname, "../..");
const SCANNED = ["src"];
/** The decider itself. */
const DECIDER = "src/lib/main-ref.ts";
/** Fixtures that make their own repos on main, and may name it (the eval suite's scaffolds and worlds, the action budgets' boards). */
const FIXTURES = ["src/lib/eval-suite/", "src/lib/action-budgets/"];

/** Files naming main by hand for another fact: how many sites, and why each may. */
const ALLOWED = new Map<string, { sites: number; why: string }>([
  // Words a reader is shown, never handed to git.
  ["src/lib/lander.ts", { sites: 2, why: "the rebase hint a branch with no shared history is given (`origin/main`), and driftError's word for the record's branch where the drift names none" }],
  ["src/lib/commit-subject.ts", { sites: 1, why: "the hint a too-long subject is given, a command the Do runs in its own clone (`origin/main`)" }],
  ["src/lib/product-workspace.ts", { sites: 4, why: "shellRoute's command printed for a person, twice, and checkoutBranch, a read of the branch the checkout has checked out (another fact, as pushMain's), whose failure reads main" }],
  ["src/lib/landing-graph.ts", { sites: 5, why: "the landing graph's stage key `main` for the steps that move main, a word on Landing's page" }],
  ["src/components/ReleaseControl.tsx", { sites: 2, why: "the word Releases shows where an install names no commit" }],
  ["src/lib/tools/signed-amendments.ts", { sites: 1, why: "a relationship's release kind (`ref: main`), a word for commits on the default branch" }],
  ["src/lib/delivery/targets.ts", { sites: 1, why: "a publish target's declared branch on the host it publishes to, defaulting to main (the briefing's push branch, another fact)" }],
  ["src/lib/environments/taken-images.ts", { sites: 1, why: "which side of a check's image build was chosen, `base` or `main`" }],
  ["src/lib/check-place/cell.ts", { sites: 1, why: "an image build's side (`main` or `candidate`), a word" }],
  ["src/lib/shell-agent-core.ts", { sites: 1, why: "the shell agent's default branch for an older hub that sends none (AFK-4232)" }],
  ["src/lib/lander-stand-ins.ts", { sites: 1, why: "the lander tests' stand-in git of record, which a fixture makes on main" }],
]);

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (/\.(ts|tsx|mts)$/.test(name) && !name.endsWith(".d.ts") && !/\.(test|guard)\.(ts|tsx|mts)$/.test(name) && !/-testing\.ts$/.test(name)) out.push(full);
  }
  return out;
}

/** A string naming main by its full ref, or by its short name with a git suffix. */
const NAMED = [
  /refs\/heads\/main(?![\w./-])/,
  /refs\/heads\/main[:^~@.]/,
  /(?:^|[\s"'`(\[])main(?:\^|~|@\{|:\S|\.\.)/,
  /\.\.main(?![\w-])/,
  /HEAD:main(?![\w-])/,
  /origin\/main(?![\w-])/,
  /--branch[ =]main(?![\w-])/,
];

/** Whether a bare "main" here is a value handed on, rather than a word compared or a property's. */
function handedOn(node: ts.Node): boolean {
  const p = node.parent;
  if (!p) return false;
  if (ts.isArrayLiteralExpression(p)) return true;
  if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.arguments?.includes(node as ts.Expression)) return true;
  if (ts.isBinaryExpression(p) && p.right === node && (p.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || p.operatorToken.kind === ts.SyntaxKind.BarBarToken)) return true;
  if (ts.isParameter(p) && p.initializer === node) return true;
  if (ts.isConditionalExpression(p) && (p.whenTrue === node || p.whenFalse === node)) return true;
  if (ts.isReturnStatement(p)) return true;
  if (ts.isVariableDeclaration(p) && p.initializer === node) return true;
  if (ts.isArrowFunction(p) && p.body === node) return true;
  return false;
}

/** Each site in `text` naming main by hand, as `line: text`. */
export function mainSites(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const at = (n: ts.Node, what: string) => out.push(`${source.getLineAndCharacterOfPosition(n.getStart(source)).line + 1}: ${what.slice(0, 120)}`);
  const visit = (n: ts.Node): void => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
      if (NAMED.some((r) => r.test(n.text))) at(n, n.text);
      else if (n.text === "main" && handedOn(n) && !ts.isLiteralTypeNode(n.parent)) at(n, '"main"');
    } else if (ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) {
      // A part followed by a substitution reads as though the substitution were a path.
      const followed = ts.isTemplateTail(n) ? n.text : `${n.text}x`;
      if (NAMED.some((r) => r.test(followed))) at(n, n.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(source);
  return out;
}

describe("main is named only by its decider (AFK-2617)", () => {
  const files = SCANNED.flatMap((d) => sourceFiles(path.join(ROOT, d)));
  const found = new Map<string, string[]>();
  for (const full of files) {
    const rel = path.relative(ROOT, full).split(path.sep).join("/");
    if (rel === DECIDER || FIXTURES.some((f) => rel.startsWith(f))) continue;
    const sites = mainSites(rel, readFileSync(full, "utf8"));
    if (sites.length) found.set(rel, sites);
  }

  it("finds no site outside the decider but those ALLOWED lists, as many as it lists", () => {
    const wrong: string[] = [];
    for (const [file, sites] of found) {
      const allowed = ALLOWED.get(file);
      if (!allowed) wrong.push(`${file} names main by hand: read it through mainRefOf or mainNameOf (main-ref.ts)\n  ${sites.join("\n  ")}`);
      else if (sites.length > allowed.sites) wrong.push(`${file} has ${sites.length} sites naming main by hand, and ALLOWED lists ${allowed.sites}: read the new one through main-ref.ts\n  ${sites.join("\n  ")}`);
    }
    expect(wrong).toEqual([]);
  });

  it("lists no file in ALLOWED with fewer sites than it says, so the list only shrinks", () => {
    const stale = [...ALLOWED].filter(([file, a]) => (found.get(file)?.length ?? 0) < a.sites).map(([file, a]) => `${file}: listed ${a.sites}, found ${found.get(file)?.length ?? 0}`);
    expect(stale).toEqual([]);
  });

  it("catches each form it names, and passes a word", () => {
    const caught = (src: string) => mainSites("x.ts", src).length;
    expect(caught('run("git", ["rev-parse", "refs/heads/main"]);')).toBe(1);
    expect(caught('run("git", ["rev-parse", "main^{commit}"]);')).toBe(1);
    expect(caught("run(\"git\", [\"show\", `main:${p}`]);")).toBe(1);
    expect(caught("run(\"git\", [\"show\", `refs/heads/main:${p}`]);")).toBe(1);
    expect(caught('run("git", ["log", "main..HEAD"]);')).toBe(1);
    expect(caught('run("git", ["log", "x..main"]);')).toBe(1);
    expect(caught('run("git", ["push", "origin", "HEAD:main"]);')).toBe(1);
    expect(caught('run("git", ["clone", "--branch", "main", url]);')).toBe(1);
    expect(caught('const ref = r.ref || "main";')).toBe(1);
    expect(caught('function f(branch = "main") {}')).toBe(1);
    expect(caught('const ref = a ? "main" : b;')).toBe(1);
    expect(caught('ownCommit(bare, "main", null);')).toBe(1);
    expect(caught('if (version === "main") go();')).toBe(0);
    expect(caught('const r = { ref: "main" as const };')).toBe(0);
    expect(caught('type T = "main" | "tags";')).toBe(0);
    expect(caught("const why = `${x} is not on main: a delivery runs only landed code`;")).toBe(0);
    expect(caught('const s = "refs/heads/mainline";')).toBe(0);
  });
});
