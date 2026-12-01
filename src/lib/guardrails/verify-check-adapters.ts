import ts from "typescript";
import { allNodes, parse, printed, writes } from "./ts-code";

/**
 * Whether the adapter whose `verify` verify-check.test.ts pins is the one a
 * delivery runs (AFK-11020): helm.ts's `helmTarget` literal holds that one
 * `verify` and no spread, computed name or second `verify`, and helm.ts uses
 * no `this` or `super`, so no method of helmTarget writes over it; helm.ts names
 * helmTarget only in its declaration (verify-check.ts), so no alias of it
 * or write to a member of it stands there either; and deliver.ts hands
 * `executeJudged` the adapter `ADAPTERS` names, as it is. Each use deliver.ts
 * makes of `ADAPTERS`, a picked `adapter` and a resume's `adapters` is one of
 * those main makes, allowed by name rather than by what it isn't: a pick by
 * `<x>.spec.kind`, a member called or tested, or `adapter` handed to
 * `executeJudged`, so an alias, a spread, a wrap, an `Object.assign` or a
 * `Reflect.set` fails. No other file names `helmTarget`.
 */

const HELM = "src/lib/delivery/helm.ts";
const DELIVER = "src/lib/delivery/deliver.ts";

/** The object literal a top-level const of that name is made from. */
function literalOf(source: ts.SourceFile, name: string): ts.ObjectLiteralExpression | undefined {
  const declared = source.statements.filter(ts.isVariableStatement).flatMap((s) => [...s.declarationList.declarations]);
  const init = declared.find((d) => d.name.getText(source) === name)?.initializer;
  return init && ts.isObjectLiteralExpression(init) ? init : undefined;
}

/** What in a literal could stand over one of its named members: a spread, or a computed name. */
function overrides(literal: ts.ObjectLiteralExpression): ts.ObjectLiteralElementLike[] {
  return literal.properties.filter((p) => ts.isSpreadAssignment(p) || (p.name !== undefined && ts.isComputedPropertyName(p.name)));
}

/** What is wrong with helm.ts's helmTarget literal, beside the `verify` method its pin holds. */
export function helmLiteralFaults(helm: string): string[] {
  const source = parse(HELM, helm);
  const literal = literalOf(source, "helmTarget");
  if (!literal) return [`${HELM}'s helmTarget isn't an object literal`];
  const verifies = literal.properties.filter((p) => p.name?.getText(source) === "verify").length;
  const faults = overrides(literal).length || verifies !== 1 ? [`${HELM}'s helmTarget holds something that could stand over its verify`] : [];
  // A method of helmTarget reaches it as `this`, or sets its members through `super`, past its name; main's helm.ts has neither.
  const past = [ts.SyntaxKind.ThisKeyword, ts.SyntaxKind.SuperKeyword];
  if (allNodes(source).some((n) => past.includes(n.kind))) faults.push(`${HELM} uses \`this\` or \`super\`, which can reach helmTarget past its name`);
  return faults;
}

/** The forms deliver.ts picks an adapter by, as code. */
export const ADAPTER_PICKS = ["adapter = ADAPTERS[t.spec.kind]", "adapter = target ? adapters[target.spec.kind] : null"];

/** A use that is what it names: a declaration's or a parameter's own name. */
const naming = (n: ts.Identifier) => (ts.isVariableDeclaration(n.parent) || ts.isParameter(n.parent)) && n.parent.name === n;

/** `e.<member>(...)`, `!e.<member>` or `if (e.<member>)`: a member read, never handed on, aliased or written. */
function memberRead(e: ts.Expression): boolean {
  const access = e.parent;
  if (!ts.isPropertyAccessExpression(access) || access.expression !== e) return false;
  const p = access.parent;
  const called = ts.isCallExpression(p) && p.expression === access;
  return [called, ts.isPrefixUnaryExpression(p), ts.isIfStatement(p)].some(Boolean);
}

/** One of the declarations deliver.ts picks an adapter by. */
const isPick = (n: ts.Node) => ts.isVariableDeclaration(n) && ADAPTER_PICKS.includes(printed(n, n.getSourceFile()));

/** `ADAPTERS[<x>.spec.kind]`, picked whole or one of its members read. */
function pickedByKind(n: ts.Identifier): boolean {
  const access = n.parent;
  if (!ts.isElementAccessExpression(access) || !/^\w+\.spec\.kind$/.test(access.argumentExpression.getText())) return false;
  return isPick(access.parent) || memberRead(access);
}

/** `ADAPTERS` where a use is allowed: its declaration, a resume's default `adapters`, or picked by kind. */
function adaptersUse(n: ts.Identifier): boolean {
  const defaulted = ts.isParameter(n.parent) && n.parent.initializer === n && n.parent.name.getText() === "adapters";
  return [naming(n) && ts.isVariableDeclaration(n.parent), defaulted, pickedByKind(n)].some(Boolean);
}

/** The call whose argument a node is, where it is one. */
const argumentOf = (n: ts.Node) => (ts.isCallExpression(n.parent) && n.parent.arguments.includes(n as ts.Expression) ? n.parent : undefined);

/** `adapter` where a use is allowed: a pick, executeJudged's own parameter, a member read, or handed to executeJudged as it is. */
function adapterUse(n: ts.Identifier): boolean {
  const parameter = ts.isParameter(n.parent) && n.parent.name === n;
  const own = parameter && ts.isFunctionDeclaration(n.parent.parent) && n.parent.parent.name?.text === "executeJudged";
  const handed = argumentOf(n)?.expression.getText() === "executeJudged";
  return [naming(n) && isPick(n.parent), own, memberRead(n), handed].some(Boolean);
}

/** `adapters` where a use is allowed: the resume's parameter, or read inside its pick. */
function resumeAdaptersUse(n: ts.Identifier): boolean {
  let d: ts.Node = n;
  while (d.parent && !ts.isVariableDeclaration(d)) d = d.parent;
  return naming(n) || isPick(d);
}

/** Each use of `name` in deliver.ts that `allowed` doesn't allow, as code. */
function strayUses(source: ts.SourceFile, name: string, allowed: (n: ts.Identifier) => boolean): string[] {
  return allNodes(source)
    .filter((n): n is ts.Identifier => ts.isIdentifier(n) && n.text === name)
    .filter((n) => !allowed(n))
    .map((n) => printed(n.parent, source));
}

/** What is wrong with how deliver.ts picks the adapter it hands executeJudged. */
export function adapterFaults(deliver: string): string[] {
  const source = parse(DELIVER, deliver);
  const faults: string[] = [];
  const literal = literalOf(source, "ADAPTERS");
  if (!literal || overrides(literal).length) faults.push(`${DELIVER}'s ADAPTERS isn't a literal of named adapters alone`);
  const written = writes(source, source).filter((w) => /^(ADAPTERS|adapters?)\b/.test(w.target));
  const stray = [...strayUses(source, "ADAPTERS", adaptersUse), ...strayUses(source, "adapter", adapterUse), ...strayUses(source, "adapters", resumeAdaptersUse)];
  for (const w of [...written.map((w) => w.text), ...stray]) faults.push(`${DELIVER} writes, spreads or wraps an adapter: ${w}`);
  const judged = allNodes(source).filter((n): n is ts.CallExpression => ts.isCallExpression(n) && n.expression.getText(source) === "executeJudged");
  if (judged.some((c) => c.arguments[5]?.getText(source) !== "adapter")) faults.push(`${DELIVER} hands executeJudged something other than the adapter it picked`);
  const picks = allNodes(source).filter(ts.isVariableDeclaration).filter((d) => d.name.getText(source) === "adapter");
  for (const p of picks.map((d) => printed(d, source)).filter((p) => !ADAPTER_PICKS.includes(p))) faults.push(`${DELIVER} picks an adapter otherwise: ${p}`);
  // A resume's adapters default to ADAPTERS, so its call here hands it none of its own.
  const resumes = allNodes(source).filter((n): n is ts.CallExpression => ts.isCallExpression(n) && n.expression.getText(source) === "resumeInterruptedDeliveries");
  if (resumes.some((c) => c.arguments.length > 0)) faults.push(`${DELIVER} hands a resume adapters of its own`);
  return faults;
}

/** The files under the tree, other than helm.ts and deliver.ts, that name helmTarget, so could reach its verify. */
export function helmTargetReaches(files: { path: string; text: string }[]): string[] {
  return files
    .filter((f) => ![HELM, DELIVER].includes(f.path) && /\bhelmTarget\b/.test(f.text))
    .map((f) => `${f.path} names helmTarget, which only helm.ts and deliver.ts may`);
}
