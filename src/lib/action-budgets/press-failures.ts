import ts from "typescript";
import { ownerOf, parsed } from "./page-writes";
import { climb, isDeclared, unset, type Facts } from "./press-facts";
import { around, calleeOf, inside } from "./press-sends";

/**
 * A press's failure in the browser's words, for `press-rules.ts` and
 * `page-writes.test.ts` (AFK-11244): a failure state drawn with no
 * `role="alert"`, and each call of the browser's `alert()`.
 */

/** A state named for a failure. */
export const FAILURE_NAME = /(error|fail|failure|failed|refused|refusal)$/i;


/** The failure states set after a write's call in the function around it, drawn with no `role="alert"`. */
export function unroledAfter(c: ts.CallExpression, facts: Facts): string[] {
  const fn = around(c, facts.owner)[0];
  const set = facts.calls.filter((s) => inside(s, fn) && s.getStart() > c.getEnd() && facts.byState.has(calleeOf(s)) && !unset(s.arguments[0]));
  const states = set.map((s) => facts.byState.get(calleeOf(s))!).filter((state) => FAILURE_NAME.test(state));
  return states.filter((state) => drawnUnroled(state, facts));
}

/** Whether a state is drawn as an element's content where no element around it, up to the first component, is `role="alert"`. */
function drawnUnroled(state: string, facts: Facts): boolean {
  const names = new Set([state, ...[...facts.from].filter(([, deps]) => deps.has(state)).map(([name]) => name)]);
  return facts.refs.some((r) => names.has(r.text) && !isDeclared(r) && contentWithoutAlert(r));
}

/** Whether a name is drawn as an intrinsic element's content, no element around it bearing `role="alert"`. */
function contentWithoutAlert(r: ts.Identifier): boolean {
  const e = contentOf(r);
  // A component handed the failure as its content draws it its own way.
  if (!e || /^[A-Z]/.test(e.parent.openingElement.tagName.getText())) return false;
  for (let n: ts.Node | undefined = e.parent; n && !ts.isFunctionLike(n); n = n.parent) {
    if (ts.isJsxElement(n) && rolesAlert(n.openingElement)) return false;
  }
  return true;
}

/** The JSX expression a name is the whole content of, as a child of an element, or null. */
function contentOf(r: ts.Node): (ts.JsxExpression & { parent: ts.JsxElement }) | null {
  let n = climb(r);
  while (isGuarded(n)) n = n.parent;
  const isChild = ts.isJsxExpression(n.parent) && ts.isJsxElement(n.parent.parent);
  return isChild ? (n.parent as ts.JsxExpression & { parent: ts.JsxElement }) : null;
}

/** Whether a value is the right of `&&`, drawn where its test holds (`{error && <p>{error}</p>}`). */
const isGuarded = (n: ts.Node) => ts.isBinaryExpression(n.parent) && n.parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && n.parent.right === n;

const rolesAlert = (e: ts.JsxOpeningElement) => e.attributes.properties.some((a) => ts.isJsxAttribute(a) && a.name.getText() === "role" && !!a.initializer?.getText().includes("alert"));

/** Each call of the browser's `alert()` in a module, by the function it sits in and its line. */
export function alertCallsIn(file: string, text: string): { owner: string; line: number }[] {
  const source = parsed(file, text);
  const out: { owner: string; line: number }[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n) && isAlert(n.expression)) out.push({ owner: ownerOf(n)?.name ?? "(module)", line: source.getLineAndCharacterOfPosition(n.getStart()).line + 1 });
    ts.forEachChild(n, visit);
  };
  visit(source);
  return out;
}

const isAlert = (e: ts.Expression) => (ts.isIdentifier(e) ? e.text === "alert" : ts.isPropertyAccessExpression(e) && e.name.text === "alert" && ["window", "globalThis"].includes(e.expression.getText()));
