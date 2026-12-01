import ts from "typescript";
import { PINS } from "./verify-check.pins";
import { adapterFaults, helmLiteralFaults } from "./verify-check-adapters";
import { allNodes, importsFrom, mentions, ownNodes, parse, printed, topFunction, topLevelNames, writes } from "./ts-code";

/**
 * What verify-check.test.ts holds (AFK-11020), read from the files' text:
 * each function returns the faults it finds, in words, and none when the
 * route from `### afk-check` to a failed delivery is as main has it.
 */

export const HELM = "src/lib/delivery/helm.ts";
export const EXEC = "src/lib/delivery/exec.ts";
export const DELIVER = "src/lib/delivery/deliver.ts";
export const PARSE = "src/lib/delivery/install-output.ts";
export const CELL = "deploy/cell/install.sh";

/** The pins, by file: each a top-level function's name, or `helmTarget.verify`, and its code a line to an entry. */
export const PINNED = PINS;

function helmTargetLiteral(source: ts.SourceFile): ts.ObjectLiteralExpression | undefined {
  const declared = source.statements.filter(ts.isVariableStatement).flatMap((s) => [...s.declarationList.declarations]);
  const init = declared.find((d) => d.name.getText(source) === "helmTarget")?.initializer;
  return init && ts.isObjectLiteralExpression(init) ? init : undefined;
}

const isCheckIf = (s: ts.Statement) => ts.isIfStatement(s) && s.expression.getText() === "check";

/** `helmTarget.verify`'s statements up to and through its `if (check)` block, as code, or null where it has none. */
function verifyCode(source: ts.SourceFile): string | null {
  const members: readonly ts.ObjectLiteralElementLike[] = helmTargetLiteral(source)?.properties ?? [];
  const methods = members.filter((p): p is ts.MethodDeclaration => ts.isMethodDeclaration(p) && p.name.getText(source) === "verify");
  const verify = methods.length === 1 ? methods[0] : undefined;
  const at = verify?.body?.statements.findIndex(isCheckIf) ?? -1;
  if (!verify?.body || at === -1) return null;
  const params = verify.parameters.map((p) => p.name.getText(source)).join(", ");
  return [`verify(${params})`, ...verify.body.statements.slice(0, at + 1).map((s) => printed(s, source))].join("\n");
}

/** What a pinned name reads as in its file now, or null where it is gone. */
export function pinnedCode(source: ts.SourceFile, name: string): string | null {
  if (name === "helmTarget.verify") return verifyCode(source);
  const fn = topFunction(source, name);
  return fn ? printed(fn, source) : null;
}

/** What is wrong with the pinned functions of one file, given its text. */
export function pinFaults(file: string, text: string): string[] {
  const source = parse(file, text);
  return Object.entries(PINNED[file] ?? {})
    .filter(([name, lines]) => pinnedCode(source, name) !== lines.join("\n"))
    .map(([name]) => `${file}'s ${name} isn't the code this guard holds`);
}

/** The names the pinned code calls by, each with the module helm.ts takes it from. */
const TAKEN: [string, string][] = [
  ["kubeAs", "./exec"],
  ["run", "./exec"],
  ["parseInstallOutput", "./install-output"],
];

/** What is wrong with the names the pinned code calls by: helm.ts's imports and helmTarget, and deliver.ts's adapter. */
export function wiringFaults(helm: string, deliver: string): string[] {
  const h = parse(HELM, helm);
  const names = topLevelNames(h);
  const faults = TAKEN.filter(([name, module]) => !importsFrom(h, module).includes(name) || names.filter((n) => n === name).length !== 1).map(
    ([name, module]) => `${HELM} doesn't take ${name} from ${module} alone`,
  );
  // Its declaration alone, so nothing sets, assigns over or hands on helmTarget after the literal.
  if (mentions(h, "helmTarget") !== 1) faults.push(`${HELM} names helmTarget past its declaration`);
  const d = parse(DELIVER, deliver);
  const adapter = allNodes(d).some((n) => ts.isPropertyAssignment(n) && printed(n, d) === "helm: helmTarget");
  // Its import from helm.ts and its place in the adapters, and nothing else.
  if (![importsFrom(d, "./helm").includes("helmTarget"), adapter, mentions(d, "helmTarget") === 2].every(Boolean)) faults.push(`${DELIVER} doesn't run helm.ts's helmTarget for a helm target, and only that`);
  return [...faults, ...helmLiteralFaults(helm), ...adapterFaults(deliver)];
}

/** The calls that would settle a promise rather than pass its failure on. */
const SETTLES = /^(then|catch|finally|allSettled|any|race)$/;

/** `kubeAs`'s last statement, where its body ends in a try block. */
function tryEnd(fn: ts.FunctionDeclaration): ts.Statement | undefined {
  const end = fn.body?.statements.at(-1);
  return end && ts.isTryStatement(end) ? end.tryBlock.statements.at(-1) : undefined;
}

/** What is wrong with `kubeAs` in exec.ts: anything that could keep its callback's failure from its caller. */
export function kubeAsFaults(exec: string): string[] {
  const source = parse(EXEC, exec);
  const fn = topFunction(source, "kubeAs");
  if (!fn?.body) return [`${EXEC} has no kubeAs`];
  const callback = fn.parameters[1]?.name.getText(source);
  const all = allNodes(fn.body);
  const last = tryEnd(fn);
  const faults: string[] = [];
  if (!last || printed(last, source) !== `return await ${callback}(k, env, scriptEnv);`) faults.push(`${EXEC}'s kubeAs doesn't end by returning its callback's own result`);
  if (all.some(ts.isCatchClause)) faults.push(`${EXEC}'s kubeAs catches`);
  for (const call of all.filter(ts.isPropertyAccessExpression).filter((n) => SETTLES.test(n.name.text))) faults.push(`${EXEC}'s kubeAs calls .${call.name.text}`);
  const returns = ownNodes(fn.body).filter(ts.isReturnStatement).length;
  const uses = all.filter((n) => ts.isIdentifier(n) && n.text === callback).length;
  if (returns !== 1 || uses !== 1) faults.push(`${EXEC}'s kubeAs returns, or uses its callback, somewhere else`);
  return faults;
}

/** The `### afk-check` test, as code: the loop's first statement. */
export const MARKER_TEST = `if (/^### afk-check\\s*$/.test(line)) {
    check = true;
    continue;
}`;

/** Whether parseInstallOutput reads every line of its output, testing each for the marker first. */
function loopFaults(fn: ts.FunctionDeclaration, source: ts.SourceFile, out: string): string[] {
  const loops = fn.body!.statements.filter(ts.isForOfStatement);
  const loop = loops.length === 1 ? loops[0] : undefined;
  const header = loop ? `${printed(loop.initializer, source)} of ${printed(loop.expression, source)}` : "";
  if (header !== `const line of ${out}.split("\\n")`) return [`${PARSE}'s parseInstallOutput doesn't read every line of its output`];
  const first = ts.isBlock(loop!.statement) ? loop!.statement.statements[0] : loop!.statement;
  return first && printed(first, source) === MARKER_TEST ? [] : [`${PARSE}'s parseInstallOutput doesn't test each line for \`### afk-check\` first`];
}

/** Whether `check`, declared false and set only by the marker, is what parseInstallOutput returns, once, at its end. */
function returnFaults(fn: ts.FunctionDeclaration, source: ts.SourceFile): string[] {
  const returns = ownNodes(fn.body!).filter(ts.isReturnStatement);
  const only = returns.length === 1 ? returns[0] : undefined;
  const value = only === fn.body!.statements.at(-1) ? only?.expression : undefined;
  const carries = value && ts.isObjectLiteralExpression(value) ? value.properties.some((p) => ["check", "check: check"].includes(printed(p, source))) : false;
  return carries ? [] : [`${PARSE}'s parseInstallOutput doesn't return check once, at its end`];
}

/** What is wrong with `parseInstallOutput`'s reading of `### afk-check`. */
export function parseFaults(text: string): string[] {
  const source = parse(PARSE, text);
  const fn = topFunction(source, "parseInstallOutput");
  if (!fn?.body) return [`${PARSE} has no parseInstallOutput`];
  const out = fn.parameters[0]?.name.getText(source) ?? "";
  const faults = [...loopFaults(fn, source, out), ...returnFaults(fn, source)];
  const declared = allNodes(fn.body).filter(ts.isVariableDeclaration).filter((d) => d.name.getText(source) === "check");
  if (declared.map((d) => printed(d, source)).join() !== "check = false") faults.push(`${PARSE}'s parseInstallOutput doesn't start check at false, once`);
  const written = writes(fn.body, source);
  if (written.filter((w) => w.target === "check").map((w) => w.text).join() !== "check = true") faults.push(`${PARSE}'s parseInstallOutput sets check somewhere else`);
  if (written.some((w) => w.target === out)) faults.push(`${PARSE}'s parseInstallOutput sets ${out}`);
  return faults;
}

/** deploy/cell/install.sh's two check modes, as code: a retiring cell's, then the fence's. */
export const CELL_CHECKS = [
  `  if checking; then
    h list --namespace "$NS" --deployed --failed --pending --superseded --uninstalled --uninstalling --output json > "$WORK/releases.json"
    k get pv -o json > "$WORK/volumes.json"
    python3 -I "$DIR/retire.py" check "$CELL_NAME" "$NS" "$WORK"
    exit 0
  fi`,
  'if checking; then state_read -; "$DIR/check.sh" "$CELL" routes; "$DIR/check.sh" "$CELL" workloads; exec "$DIR/check.sh" "$CELL" zot; fi',
];

/** How many times deploy/cell/install.sh says it has a check mode: where it retires a cell and where it delivers the fence. */
export const DECLARES = 2;

/** A script's lines with comments and blank lines set aside, as bundle-checks.test.ts reads install.sh. */
function code(text: string): string[] {
  return text.split("\n").filter((l) => l.trim() !== "" && !/^\s*#/.test(l));
}

/** The block from an `if checking; then` line to the `fi` at its indent, or the one line where it closes itself. */
function blockFrom(lines: string[], at: number): string {
  const line = lines[at];
  const close = /;\s*fi$/.test(line) ? at : lines.indexOf(`${/^\s*/.exec(line)![0]}fi`, at + 1);
  return lines.slice(at, Math.max(close, at) + 1).join("\n");
}

/** What is wrong with deploy/cell/install.sh's check modes, given its text. */
export function cellFaults(install: string): string[] {
  const faults: string[] = [];
  const lines = code(install);
  const starts = lines.flatMap((l, at) => (/\bchecking\b/.test(l) ? [at] : []));
  if (starts.map((at) => blockFrom(lines, at)).join("\n\n") !== CELL_CHECKS.join("\n\n")) faults.push(`${CELL}'s check modes aren't the blocks this guard holds`);
  const strict = lines.indexOf("set -euo pipefail");
  if (strict === -1 || strict > (starts[0] ?? lines.length)) faults.push(`${CELL} doesn't run under \`set -euo pipefail\` before its check modes`);
  if (lines.filter((l) => l.trim() === "declare_check").length !== DECLARES) faults.push(`${CELL} no longer says it has a check mode: not ${DECLARES} \`declare_check\` lines`);
  return faults;
}
