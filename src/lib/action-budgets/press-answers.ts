import ts from "typescript";
import { FAILURE_NAME } from "./press-failures";
import { calleeOf } from "./press-sends";

/**
 * What `press-lifts.ts` reads of afk's answer to a write (AFK-11750): whether
 * a call sits on the path a failure takes, and whether a call hands the
 * answer on to be drawn, a failure's words and setters left out.
 */

/** Whether a call sits on a failure's path: in a `catch`, or a branch taken only where the answer isn't ok. */
export function onFailure(c: ts.Node, fn: ts.Node): boolean {
  for (let n = c; n.parent && n !== fn; n = n.parent) if (failureBranch(n)) return true;
  return false;
}

/** Whether a node is a `catch`'s, or the branch of an `if` taken only where the answer failed. */
function failureBranch(n: ts.Node): boolean {
  const p = n.parent;
  if (ts.isCatchClause(p)) return true;
  if (!ts.isIfStatement(p)) return false;
  return p.thenStatement === n ? failed(p.expression) : p.elseStatement === n && succeeded(p.expression);
}

/** A test that holds where the answer failed (`!res.ok`, `res.ok === false`, `error`). */
function failed(e: ts.Expression): boolean {
  if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.ExclamationToken) return succeeded(e.operand);
  if (ts.isBinaryExpression(e)) return failedBoth(e);
  return FAILURE_NAME.test(e.getText());
}

/** A binary test that holds where the answer failed: either side of `||`, or `ok === false`. */
function failedBoth(e: ts.BinaryExpression): boolean {
  const op = e.operatorToken.kind;
  if (op === ts.SyntaxKind.BarBarToken) return failed(e.left) || failed(e.right);
  if (EQUALS.has(op)) return succeeded(e.left) && e.right.kind === ts.SyntaxKind.FalseKeyword;
  return FAILURE_NAME.test(e.getText());
}

const EQUALS = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken]);

/** A test that holds where the answer is ok (`res.ok`, `ok`). */
const succeeded = (e: ts.Expression): boolean => (ts.isParenthesizedExpression(e) ? succeeded(e.expression) : (ts.isIdentifier(e) || ts.isPropertyAccessExpression(e)) && /(^|\.)ok$/.test(e.getText()));

/** Whether a call between the write and the clear hands afk's answer on: its arguments name the value the write's answer is bound to. */
export function drawsAnswer(c: ts.CallExpression, send: ts.CallExpression): boolean {
  const names = answerNames(send);
  if (!names.size || failureWorded(c)) return false;
  return c.arguments.some((a) => refersTo(a, names));
}

/** A call that words or sets a failure, whose argument is no result drawn. */
const failureWorded = (c: ts.CallExpression) => isFailureSetter(c) || ["failureOf", "pressFailure"].includes(calleeOf(c));

/** Whether an expression is still part of the one its parent makes, short of a statement or a function. */
const within = (n: ts.Node) => !!n.parent && !ts.isStatement(n.parent) && !ts.isFunctionLike(n.parent);

/** Whether a call is worked into another call's argument (`setSaid(failureWords(res))`), which hands the answer on only as that call does. */
export function inArgument(c: ts.Node): boolean {
  for (let n = c; within(n); n = n.parent) {
    if (ts.isCallExpression(n.parent) && n.parent.arguments.includes(n as ts.Expression)) return true;
  }
  return false;
}

/** A failure's setter (`setError`), whose argument is no result drawn. */
export const isFailureSetter = (c: ts.CallExpression) => /^set/.test(calleeOf(c)) && FAILURE_NAME.test(calleeOf(c));

/** The names afk's answer to a write is bound to (`const res = await send(…)`, `const { data } = …`). */
function answerNames(send: ts.CallExpression): Set<string> {
  let n: ts.Node = send;
  while (within(n) && !ts.isVariableDeclaration(n.parent)) n = n.parent;
  const decl = n.parent;
  if (!decl || !ts.isVariableDeclaration(decl)) return new Set();
  const out = new Set<string>();
  const read = (b: ts.BindingName) => (ts.isIdentifier(b) ? out.add(b.text) : b.elements.forEach((e) => !ts.isOmittedExpression(e) && read(e.name)));
  read(decl.name);
  return out;
}

/** Whether an expression names one of the names, other than as a property's own name. */
function refersTo(n: ts.Node, names: Set<string>): boolean {
  if (ts.isIdentifier(n)) return names.has(n.text) && !isPropertyName(n);
  return !!ts.forEachChild(n, (k) => refersTo(k, names) || undefined);
}

const isPropertyName = (n: ts.Identifier) => ts.isPropertyAccessExpression(n.parent) && n.parent.name === n;
