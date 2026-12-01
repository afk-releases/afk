/**
 * Screen copy as afk's count of "its" reads it (AFK-7188's plan, Decided 6
 * and 8): the files that hold it, the files left alone, and the strings in
 * each file. `scripts/possessive-count.mts --strings` takes its figures from
 * here (AFK-7215), and `screen-its.test.ts` holds each file's "its" to
 * `screen-its.json` (AFK-12321), so the figures and the guard read one text.
 */
import ts from "typescript";
import { guardedAmong } from "@/lib/guardrails/manifest";

/**
 * The paths of screen copy (Decided 6): `src/components` and `src/app` whole,
 * the `src/lib` paths the UX standard's `Applies to:` line named at 290bd84,
 * `src/lib/*-read.ts`, and the two folders that line left out.
 */
export const SCREEN_COPY: RegExp[] = [
  /^src\/components\//, /^src\/app\//,
  /^src\/lib\/(.+\/)?[^/]+-(words|format|copy)\.ts$/, /^src\/lib\/[^/]+-read\.ts$/,
  /^src\/lib\/(openbao-watch|vuln-alerts|guardrails\/hold|cells\/start-watch|answers-queued|journey-steps|landing-read|wait-kinds|activity-order|transcript|plan-rows)\.ts$/,
  /^src\/lib\/(domain|inbox)\//,
];

/** The two folders the UX standard's `Applies to:` line left out at 290bd84. */
export const ADDED = /^src\/lib\/(domain|inbox)\//;

/**
 * The files b84fe0b (AFK-7215) reworded outside `SCREEN_COPY`'s paths, since
 * each builds words a screen shows. `--strings`' rows leave them out, so its
 * figures stay comparable with AFK-7216's; the guard counts them.
 */
export const REWORDED_OUTSIDE = [
  "src/lib/incident-wait.ts", "src/lib/milestones.ts", "src/lib/release-train.ts", "src/lib/rest.ts",
  "src/lib/session-runner.ts", "src/lib/session-turn-ends.ts", "src/lib/store/products.ts",
  "src/lib/tools/land.ts", "src/lib/versions.ts",
];

/**
 * The `src/lib` files the UX standard's `Applies to:` line has named since
 * 290bd84, which `SCREEN_COPY` leaves out: the guard reads them, and so does
 * `--strings`' last row (`versions.ts`, which the line names too, is in
 * `REWORDED_OUTSIDE`). A file the line gains joins this list through a change
 * of its own, which the UX manager files on adding the file to the line, as
 * the UX standard's *Copy writes things as things* says.
 */
export const APPLIES_SINCE = [
  "src/lib/hub-backups.ts", "src/lib/delivery/verdict-holds.ts", "src/lib/delivery/release-check-lines.ts",
  "src/lib/journey-changes.ts", "src/lib/journey-place.ts", "src/lib/awaits.ts", "src/lib/refused-page.ts",
  "src/lib/inbox-push.ts", "src/lib/meter-rule.ts", "src/lib/ask-answers.ts", "src/lib/ask-close.ts",
  "src/lib/ask-paste.ts", "src/lib/connections/github-binding.ts",
];

/** The files the guard reads beside `SCREEN_COPY`'s paths. */
export const BESIDE_PATHS = [...REWORDED_OUTSIDE, ...APPLIES_SINCE];

/** A non-test `.ts` or `.tsx` file under `SCREEN_COPY`'s paths. */
export const inScreenPaths = (path: string) =>
  /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path) && !path.endsWith(".d.ts") && SCREEN_COPY.some((r) => r.test(path));

/** What the rewording leaves alone (Decided 8): guardrail files, as `.afk/guardrails.yaml`'s patterns decide them, and the roles' briefings. */
export const LEFT_ALONE = (path: string, guarded: string[]) =>
  path === "src/lib/role-copy.ts" || guardedAmong([path], guarded).length > 0;

/** The wakes no agent is sent again, kept word for word to recognise past sessions by. */
export const NEVER_SENT = ["RETIRED_WAKE_TASKS"];

export interface FileString { text: string; from: number; to: number }

const LITERALS = [ts.isJsxText, ts.isStringLiteral, ts.isNoSubstitutionTemplateLiteral];
const isLiteral = (node: ts.Node): node is ts.JsxText | ts.StringLiteral | ts.NoSubstitutionTemplateLiteral => LITERALS.some((is) => is(node));

/** The words a node holds: a string or template literal, or JSX text. */
function stringText(node: ts.Node): string | undefined {
  if (isLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) return [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join(" ");
  return undefined;
}

const NEVER_COPY = [ts.isImportDeclaration, ts.isExportDeclaration, ts.isLiteralTypeNode];

/** A node whose strings are never copy: an import or export, a literal type, or a wake never sent again. */
function notCopy(node: ts.Node): boolean {
  if (NEVER_COPY.some((is) => is(node))) return true;
  if (!ts.isVariableDeclaration(node)) return false;
  return ts.isIdentifier(node.name) && NEVER_SENT.includes(node.name.text);
}

/** Each string in one file, with the lines it spans. */
export function fileStrings(path: string, text: string): FileString[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: FileString[] = [];
  const lineOf = (pos: number) => source.getLineAndCharacterOfPosition(pos).line + 1;
  const visit = (node: ts.Node) => {
    if (notCopy(node)) return;
    const s = stringText(node);
    if (s?.trim()) out.push({ text: s, from: lineOf(node.getStart(source)), to: lineOf(node.getEnd()) });
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/** Where the guard reads "its": screen copy's paths and the files beside them, less what the rewording leaves alone. */
export const itsGuarded = (path: string, guarded: string[]) =>
  (inScreenPaths(path) || BESIDE_PATHS.includes(path)) && !LEFT_ALONE(path, guarded);

/** One file's entry in `screen-its.json`: the "its" it may hold, and why, where a change raised it. */
export interface ItsEntry { its: number; reason?: string }

/** One file as the guard read it: its "its" and the strings that hold them. */
export interface ItsRead { its: number; strings: string[] }

/** Each file whose "its" differs from its entry in the baseline, in words that say what to do. */
export function itsBreaches(read: Map<string, ItsRead>, baseline: Record<string, ItsEntry>): string[] {
  const files = [...new Set([...read.keys(), ...Object.keys(baseline)])].sort();
  return files.flatMap((file) => {
    const breach = itsBreach(file, read.get(file) ?? { its: 0, strings: [] }, baseline[file]);
    return breach ? [breach] : [];
  });
}

const quoted = (strings: string[]) => strings.map((s) => `\n    "${s.trim().replace(/\s+/g, " ").slice(0, 160)}"`).join("");

function itsBreach(file: string, { its, strings }: ItsRead, entry: ItsEntry | undefined): string | undefined {
  if (!entry) return its ? `${file} holds ${its} "its" and has no entry:${quoted(strings)}` : undefined;
  if (its > entry.its) return `${file} holds ${its} "its" where the entry allows ${entry.its}:${quoted(strings)}`;
  if (its < entry.its) {
    return its
      ? `${file} holds ${its} "its" where the entry allows ${entry.its}: lower the entry to ${its}, so the slack doesn't pass to the next change.`
      : `${file} holds no "its" where the entry allows ${entry.its}: remove the entry, so the slack doesn't pass to the next change.`;
  }
  return undefined;
}

/** What a builder whose change breaches the baseline does next. */
export const ITS_ADVICE = [
  `The UX standard's principle *Copy writes things as things*: "its" stays only where it is the plainest word.`,
  `Restructure the sentence so the thing acts in a plain verb, or name who acts. Don't fall back on the passive, and don't swap in "the X's".`,
  `Where "its" is the plainest word, raise the file's entry in src/lib/screen-its.json and give it a "reason" saying why; the change Verify reads each raise and its reason.`,
  `A file holding fewer "its" than the entry allows lowers it, or removes it at none: \`npx tsx scripts/possessive-count.mts --its-baseline\` writes the counts, keeping each reason.`,
].join("\n");
